import { EventEmitter } from "node:events";
import { describe, expect, spyOn, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { Clients } from "../src/auth/clients.ts";
import { openSocket } from "../src/bun/socket.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { T3Gateway, type SocketData } from "../src/gateway/http.ts";
import { bridgeScopes, Hub } from "../src/gateway/hub.ts";
import { tunnelRelay } from "../src/gateway/preview.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import { Backend, type Frame } from "../src/vm/backend.ts";
import type { Viewer } from "../src/gateway/relay.ts";
import { testEncryption } from "./key.ts";

const traffic = { record: () => {}, refused: () => {} } as unknown as Traffic;
const unmeasured = { get: () => null, lastDisk: () => null };

/** Two VMs, each with a project and one thread, and whichever backends the test gives the fleet. */
function setup(backends: Record<string, Backend | undefined>) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const id of ["vm1", "vm2"]) store.insertVm({ id, provider: "instabox", name: id, size: "4x8", state: "ready", createdAt: 0 });
  store.setThreadVm("t1", "vm1");
  store.setThreadVm("t2", "vm2");
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends[id],
    connected: () => Object.keys(backends).filter((id) => backends[id]),
    ensure: async (id: string) => backends[id],
    lease: () => () => {},
  }) as unknown as Fleet;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
  return { store, fleet, hub, rpc: new Rpc(hub, {} as never, {} as never, traffic, () => false) };
}

function client() {
  const sent: Wire[] = [];
  const rpcClient: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
  return { sent, rpcClient };
}

/**
 * A VM's T3 server as the RPC socket sees it: records requests, lets the test push stream chunks, and lists `servers`
 * to each discovery request at once and again on `list`.
 */
function fakeVm(servers: Wire[] = [], replies: Wire = {}) {
  const requests: { tag: string; payload: unknown }[] = [];
  const streams = new Map<string, (values: unknown[]) => void>();
  const discoveries = new Set<() => void>();
  let interrupted = 0;
  let listed = servers;
  const request = (tag: string, payload: unknown, handler: (frame: Frame) => void) => {
    requests.push({ tag, payload });
    if (tag === "subscribePreviewEvents") streams.set(tag, (values) => handler({ _tag: "Chunk", values }));
    else if (tag === "subscribeDiscoveredLocalServers") {
      const send = () => handler({ _tag: "Chunk", values: [{ servers: listed, scannedAt: "2026-12-13T10:00:00.000Z", configuredUrlProbing: true }] });
      discoveries.add(send);
      queueMicrotask(send);
      return () => {
        interrupted++;
        discoveries.delete(send);
      };
    } else {
      const reply = replies[tag];
      const value = typeof reply === "function" ? reply(payload) : reply ?? { from: tag };
      queueMicrotask(() => handler({ _tag: "Exit", exit: { _tag: "Success", value } }));
    }
    return () => interrupted++;
  };
  const backend = new Backend("fake", { url: "http://unused" }, "token", openSocket);
  backend.request = request;
  const list = (next: Wire[]) => {
    listed = next;
    for (const send of discoveries) send();
  };
  return { backend, request, requests, list, push: (values: unknown[]) => streams.get("subscribePreviewEvents")?.(values), interrupted: () => interrupted };
}

const event = (threadId: string, type = "opened") => ({ type, threadId, tabId: "tab1", serverEpoch: "e1", revision: 1, createdAt: "now" });

/** A server as a VM's T3 lists it. */
const localServer = (port: number, extra: Wire = {}): Wire => ({ host: "127.0.0.1", port, url: `http://localhost:${port}`, processName: "node", pid: port + 1, terminal: null, ...extra });

/** Runs `run` with VM Bridge granting T3's tunnel scope or not, and puts back what it granted before. */
async function withTunnelScope<T>(granted: boolean, run: () => Promise<T>) {
  const grant = (on: boolean) => {
    const index = bridgeScopes.indexOf("terminal:operate");
    if (on && index < 0) bridgeScopes.push("terminal:operate");
    if (!on && index >= 0) bridgeScopes.splice(index, 1);
  };
  const had = bridgeScopes.includes("terminal:operate");
  grant(granted);
  try {
    return await run();
  } finally {
    grant(had);
  }
}

describe("preview RPC", () => {
  test("events come from every awake VM, each only for its own threads, and from a VM that wakes later", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { hub, rpc, fleet } = setup(backends);
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, { _tag: "Request", id: 1, tag: "subscribePreviewEvents", payload: {} });

    vm1.push([event("t1"), event("t2")]);
    backends.vm2 = vm2.backend;
    fleet.emit("awake", "vm2");
    vm2.push([event("t2", "navigated"), event("t1", "closed")]);
    const delivered = sent.flatMap((frame) => (frame.values as Wire[]).map((value) => [value.threadId, value.type]));
    // vm1 cannot tell the client about vm2's thread, nor vm2 about vm1's.
    expect(delivered).toEqual([
      ["t1", "opened"],
      ["t2", "navigated"],
    ]);

    await rpc.handle(rpcClient, { _tag: "Interrupt", requestId: 1 });
    expect(vm1.interrupted() + vm2.interrupted()).toBe(2);
    hub.close();
  });

  test("a thread's tabs are listed and closed on its own VM, and a VM that is not awake has none", async () => {
    const vm1 = fakeVm([], { "preview.list": { sessions: [] } });
    const { hub, rpc } = setup({ vm1: vm1.backend });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, { _tag: "Request", id: 1, tag: "preview.list", payload: { threadId: "t1" } });
    await rpc.handle(rpcClient, { _tag: "Request", id: 2, tag: "preview.close", payload: { threadId: "t1", tabId: "tab1" } });
    await Bun.sleep(0);
    expect(vm1.requests.map((request) => request.tag)).toEqual(["preview.list", "preview.close"]);

    await rpc.handle(rpcClient, { _tag: "Request", id: 3, tag: "preview.list", payload: { threadId: "t2" } });
    expect(sent.at(-1)).toMatchObject({ requestId: 3, exit: { _tag: "Success", value: { sessions: [], revision: 0 } } });
    hub.close();
  });

  test("a thread's tabs are opened and changed on its own VM, and a VM that is not awake is not woken for it", async () => {
    const tags = ["preview.open", "preview.resize", "preview.adjust"];
    const snapshot = { threadId: "t1", tabId: "tab1" };
    const vm1 = fakeVm([], Object.fromEntries(tags.map((tag) => [tag, { ...snapshot, from: tag }])));
    const { hub, rpc } = setup({ vm1: vm1.backend });
    const { sent, rpcClient } = client();
    for (const [index, tag] of tags.entries()) {
      await rpc.handle(rpcClient, { _tag: "Request", id: index, tag, payload: { threadId: "t1", tabId: "tab1", url: "https://example.com" } });
    }
    await Bun.sleep(0);
    expect(vm1.requests.map((request) => request.tag)).toEqual(tags);
    expect(sent.map((frame) => frame.exit)).toEqual(tags.map((tag) => ({ _tag: "Success", value: { ...snapshot, from: tag } })));

    // t2 is vm2's, which is asleep.
    await rpc.handle(rpcClient, { _tag: "Request", id: 9, tag: "preview.open", payload: { threadId: "t2", url: "https://example.com" } });
    expect(JSON.stringify(sent.at(-1))).toContain("This VM is asleep.");
    expect(vm1.requests).toHaveLength(tags.length);
    hub.close();
  });

  test("profile catalogs follow sockets, keep the latest frame rate and reach a VM that wakes later", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const backends: Record<string, Backend> = { vm1: vm1.backend };
    const { hub, rpc, fleet } = setup(backends);
    const a = client();
    const b = client();
    const work = { id: "work", name: "Work", kind: "persistent" };
    const home = { id: "home", name: "Home", kind: "persistent" };
    const tag = "preview.reportProfiles";
    await rpc.handle(a.rpcClient, { _tag: "Request", id: 1, tag, payload: { profiles: [work], defaultProfileId: "work", recordingFrameRate: 60 } });
    await rpc.handle(b.rpcClient, { _tag: "Request", id: 2, tag, payload: { profiles: [home], defaultProfileId: "home" } });
    expect(vm1.requests.at(-1)).toEqual({ tag, payload: { profiles: [work, home], defaultProfileId: "home", recordingFrameRate: 60 } });
    hub.previewProfiles.disconnect(b.rpcClient.cancels);
    expect(vm1.requests.at(-1)).toEqual({ tag, payload: { profiles: [work], defaultProfileId: "work", recordingFrameRate: 60 } });
    hub.previewProfiles.disconnect(a.rpcClient.cancels);
    backends.vm2 = vm2.backend;
    fleet.emit("awake", "vm2");
    expect(vm2.requests).toContainEqual(vm1.requests.at(-1)!);
    hub.close();
  });

  test("clearing a profile reaches awake VMs, survives a restart for sleepers, and surfaces a rejection", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const backends: Record<string, Backend> = { vm1: vm1.backend };
    const { hub, rpc, fleet, store } = setup(backends);
    const { rpcClient, sent } = client();
    const tag = "preview.clearProfile";
    const payload = { profileId: "work" };
    await rpc.handle(rpcClient, { _tag: "Request", id: 1, tag, payload });
    expect(vm1.requests).toEqual([{ tag, payload }]);
    expect(sent.at(-1)?.exit).toEqual({ _tag: "Success", value: null });
    hub.close();
    const next = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
    backends.vm2 = vm2.backend;
    await next.previewProfiles.clearPending("vm2", vm2.backend);
    await next.previewProfiles.clearPending("vm2", vm2.backend);
    expect(vm2.requests).toEqual([{ tag, payload }]);
    vm2.backend.call = async () => {
      throw new Error("private");
    };
    const nextRpc = new Rpc(next, {} as never, {} as never, traffic, () => false);
    await nextRpc.handle(rpcClient, { _tag: "Request", id: 2, tag, payload });
    expect(sent.at(-1)?.exit).toMatchObject({ _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "PreviewClearProfileError", profileId: "work" } }] });
    expect(JSON.stringify(sent)).not.toContain("private");
    next.close();
  });

  test("other preview methods stay refused", async () => {
    const vm1 = fakeVm();
    const { hub, rpc } = setup({ vm1: vm1.backend });
    const { sent, rpcClient } = client();
    const refused = ["preview.clearProfileX", "preview.listX"];
    for (const [index, tag] of refused.entries()) {
      await rpc.handle(rpcClient, { _tag: "Request", id: index, tag, payload: { threadId: "t1", tabId: "tab1", pid: 1, port: 3000 } });
    }
    expect(vm1.requests).toEqual([]);
    expect(sent.map((frame) => (frame.exit as { cause: { defect: string }[] }).cause[0]!.defect)).toEqual(
      refused.map((tag) => `VM Bridge does not support '${tag}'.`),
    );
    hub.close();
  });

  test("clients are told to show agents' tabs when the VMs have a server browser, and the VM gets their profiles", async () => {
    const vm1 = fakeVm();
    const { store, fleet, hub } = setup({ vm1: vm1.backend });
    expect(bridgeScopes).toContain("preview:operate");
    expect(hub.descriptor().capabilities).toMatchObject({ serverBrowser: false });
    hub.close();

    store.saveSnapshot("vm1", "config", { environment: { capabilities: { serverBrowser: true } }, providers: [] });
    const withBrowser = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
    expect(withBrowser.descriptor().capabilities).toMatchObject({ serverBrowser: true });

    const { sent, rpcClient } = client();
    const rpc = new Rpc(withBrowser, {} as never, {} as never, traffic, () => false);
    await rpc.handle(rpcClient, { _tag: "Request", id: 1, tag: "preview.reportProfiles", payload: { profiles: [], defaultProfileId: "default" } });
    expect(vm1.requests).toMatchObject([{ tag: "preview.reportProfiles", payload: { profiles: [], defaultProfileId: "default" } }]);
    expect(sent).toMatchObject([{ requestId: 1, exit: { _tag: "Success" } }]);
    withBrowser.close();
  });
});

/**
 * A VM's T3 server: hands out media tickets to VM Bridge's token, serves preview streams that echo, and tunnels to the
 * `listening` ports, where a server greets with its port and echoes.
 */
function fakeT3Server(listening: number[] = [], upload?: (request: Request) => Promise<Response>) {
  const opened: URL[] = [];
  const tunnels: number[] = [];
  const server = Bun.serve<{ url: URL }>({
    port: 0,
    fetch(request, bun) {
      const url = new URL(request.url);
      if (url.pathname === "/api/auth/websocket-ticket/media" && request.method === "POST") {
        if (request.headers.get("authorization") !== "Bearer vm-token") return new Response(null, { status: 401 });
        return Response.json({ ticket: "vm-media-ticket" });
      }
      if (url.pathname === "/api/preview-stream/upload" && upload) return upload(request);
      if (url.pathname === "/api/preview-stream/download") {
        if (request.headers.get("authorization") !== "Bearer vm-token") return new Response(null, { status: 401 });
        return new Response(url.search, { headers: { "set-cookie": "private", "content-disposition": "attachment; filename=test.txt" } });
      }
      if (url.pathname === "/api/preview/tunnel" && url.searchParams.get("wsTicket") === "vm-media-ticket") {
        // A pause does not hold compressed data back (see `Backend.media`).
        expect(request.headers.get("sec-websocket-extensions")).toBeNull();
        if (!listening.includes(Number(url.searchParams.get("port")))) return new Response(null, { status: 404, headers: { "x-t3-tunnel-port-refused": "1" } });
        return bun.upgrade(request, { data: { url } }) ? undefined : new Response(null, { status: 400 });
      }
      if (url.pathname === "/api/preview-stream/ws" && url.searchParams.get("wsTicket") === "vm-media-ticket") {
        return bun.upgrade(request, { data: { url } }) ? undefined : new Response(null, { status: 400 });
      }
      return new Response(null, { status: 404 });
    },
    websocket: {
      open(socket: ServerWebSocket<{ url: URL }>) {
        if (socket.data.url.pathname === "/api/preview/tunnel") {
          const port = Number(socket.data.url.searchParams.get("port"));
          tunnels.push(port);
          return void socket.send(new TextEncoder().encode(`port ${port}`));
        }
        opened.push(socket.data.url);
        if (socket.data.url.searchParams.get("tabId") === "gone") return socket.close(4404, "tab closed");
        socket.send(new Uint8Array([0xff, 0xd8, 1, 2]));
        socket.send(JSON.stringify({ type: "control", canOperate: true }));
      },
      message(socket, message) {
        socket.send(typeof message === "string" ? `echo ${message}` : message);
      },
    },
  });
  return { server, opened, tunnels };
}

/** A VM reached over HTTP like a real one, whose RPC socket lists `servers`. */
function tunnelVm(vmId: string, origin: string, servers: Wire[]) {
  const backend = new Backend(vmId, { url: origin }, "vm-token", openSocket);
  backend.request = fakeVm(servers).request;
  return backend;
}

/** VM Bridge's T3 surface on a real listener, as index.ts serves it, with one paired device. */
function bridge(backends: Record<string, Backend | undefined>) {
  const { hub, rpc, store } = setup(backends);
  const clients = new Clients(store.db);
  const gateway = new T3Gateway(hub, rpc, clients);
  const server = Bun.serve<SocketData | { viewer: Viewer }>({
    port: 0,
    fetch(request, bun) {
      const relay = (upgrade: Request, viewer: Viewer) => (bun.upgrade(upgrade, { data: { viewer } }) ? undefined : null);
      return gateway.fetch(request, (upgrade, data) => (bun.upgrade(upgrade, { data }) ? undefined : null), relay);
    },
    websocket: {
      open: (socket) => ("viewer" in socket.data ? socket.data.viewer.opened(socket) : undefined),
      message: (socket, raw) => ("viewer" in socket.data ? socket.data.viewer.received(raw) : undefined),
      close: (socket) => ("viewer" in socket.data ? socket.data.viewer.closed() : undefined),
    },
  });
  const bearer = clients.exchange(clients.createLink("Laptop").token)!;
  const ticket = async (use: string) => {
    const response = await fetch(`${server.url.origin}/api/auth/websocket-ticket/${use}`, { method: "POST", headers: { authorization: `Bearer ${bearer}` } });
    return ((await response.json()) as { ticket: string }).ticket;
  };
  const deviceId = clients.authenticate(bearer)!.id;
  return { server, gateway, hub, rpc, ticket, deviceId, backends, stop: () => (gateway.close(), hub.close(), server.stop(true)) };
}

/** Opens a preview stream, or a tunnel with `path`, as T3 clients do, and records what arrives and how it ends. */
function watchTab(origin: string, query: string, path = "/api/preview-stream/ws") {
  const socket = new WebSocket(`${origin.replace(/^http/, "ws")}${path}?${query}`);
  socket.binaryType = "arraybuffer";
  const received: (string | number[])[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    socket.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason })),
  );
  socket.addEventListener("message", (event) => received.push(typeof event.data === "string" ? event.data : [...new Uint8Array(event.data)]));
  const opened = new Promise<void>((resolve) => socket.addEventListener("open", () => resolve()));
  return { socket, received, closed, opened };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
};

describe("preview stream relay", () => {
  test("the stream ticket also answers its picker, including cancellation, only on the awake owner", async () => {
    const uploads: string[][] = [];
    const vm = fakeT3Server([], async (request) => {
      const url = new URL(request.url);
      expect(Object.fromEntries(url.searchParams)).toEqual({ threadId: "t2", tabId: "tab", chooser: "pick+1" });
      expect(request.headers.get("authorization")).toBe("Bearer vm-token");
      expect(request.headers.get("cookie")).toBeNull();
      const files = (await request.formData()).getAll("file") as File[];
      uploads.push(await Promise.all(files.map(async (file) => file.name + "=" + (await file.text()))));
      return files.length ? new Response(null, { status: 204 }) : new Response("private", { status: 409, headers: { "set-cookie": "private" } });
    });
    using _vm = vm.server;
    const { server, ticket, stop } = bridge({ vm2: new Backend("vm2", { url: vm.server.url.origin }, "vm-token", openSocket) });
    try {
      const media = await ticket("media");
      const tab = watchTab(server.url.origin, `threadId=t2&tabId=tab&wsTicket=${media}`);
      await until(() => tab.received.length === 2);
      const upload = (token: string, threadId: string, body = new FormData()) =>
        fetch(`${server.url.origin}/api/preview-stream/upload?threadId=${threadId}&tabId=tab&chooser=pick%2B1&extra=x&wsTicket=${token}`, {
          method: "POST",
          body,
          headers: { cookie: "client", authorization: "Bearer client" },
        });
      expect((await upload(await ticket("rpc"), "t2")).status).toBe(401);
      expect((await upload(media, "t1")).status).toBe(409);
      expect(uploads).toEqual([]);
      const form = new FormData();
      form.append("file", new File(["{}"], "data.json", { type: "application/json" }));
      form.append("file", new File(["a\0b"], "two.bin"));
      expect((await upload(media, "t2", form)).status).toBe(204);
      const cancelled = await upload(media, "t2");
      expect(cancelled.status).toBe(409);
      expect(cancelled.headers.has("set-cookie")).toBe(false);
      expect(await cancelled.text()).toBe("The page's file picker is no longer open.");
      expect(uploads).toEqual([["data.json={}", "two.bin=a\0b"], []]);
    } finally {
      stop();
    }
  });

  test("a viewer without preview:operate cannot clear data, control a tab or upload", async () => {
    const vm = fakeT3Server();
    using _vm = vm.server;
    const { server, rpc, ticket, stop } = bridge({ vm1: new Backend("vm1", { url: vm.server.url.origin }, "vm-token", openSocket) });
    const index = bridgeScopes.indexOf("preview:operate");
    bridgeScopes.splice(index, 1);
    try {
      const { rpcClient, sent } = client();
      await rpc.handle(rpcClient, { _tag: "Request", id: 1, tag: "preview.clearProfile", payload: { profileId: "work" } });
      expect(sent[0]?.exit).toMatchObject({ _tag: "Failure", cause: [{ error: { _tag: "EnvironmentAuthorizationError", requiredScope: "preview:operate" } }] });
      const query = `threadId=t1&tabId=tab&wsTicket=${await ticket("media")}`;
      const tab = watchTab(server.url.origin, query);
      await until(() => tab.received.length === 2);
      expect(vm.opened[0]?.searchParams.get("interactive")).toBe("false");
      const result = await fetch(`${server.url.origin}/api/preview-stream/upload?${query}&chooser=pick`, { method: "POST", body: new FormData() });
      expect(result.status).toBe(403);
    } finally {
      bridgeScopes.splice(index, 0, "preview:operate");
      stop();
    }
  });

  test("stream navigation uses the owner's real port and ends when it goes offline", async () => {
    const vm = fakeT3Server();
    using _vm = vm.server;
    const { server, ticket, hub, stop } = bridge({ vm2: new Backend("vm2", { url: vm.server.url.origin }, "vm-token", openSocket) });
    hub.settings.set("previewPorts", [{ port: 20000, vmId: "vm2", vmPort: 3000, seenAt: Date.now() }]);
    try {
      const tab = watchTab(server.url.origin, `threadId=t2&tabId=tab1&paused=true&wsTicket=${await ticket("media")}`);
      await tab.opened;
      tab.socket.send(JSON.stringify({ type: "navigate", url: "http://[::1]:20000/app?q=1#x" }));
      tab.socket.send(JSON.stringify({ type: "paste", text: "localhost:20000" }));
      await until(() => tab.received.length === 4);
      expect(vm.opened[0]!.searchParams.get("paused")).toBe("true");
      expect(tab.received.slice(-2)).toEqual(['echo {"type":"navigate","url":"http://[::1]:3000/app?q=1#x"}', 'echo {"type":"paste","text":"localhost:20000"}']);
      hub.emit("offline", "vm2");
      expect((await tab.closed).code).toBe(4404);
    } finally {
      stop();
    }
  });

  test("reaches the thread's VM with its own ticket and only T3's parameters, and passes frames both ways", async () => {
    const vm = fakeT3Server();
    using _vm = vm.server;
    const { server, ticket, stop } = bridge({ vm1: new Backend("vm1", { url: vm.server.url.origin }, "vm-token", openSocket) });
    try {
      const tab = watchTab(server.url.origin, `threadId=t1&tabId=tab1&maxWidth=800&maxHeight=600&interactive=false&extra=1&wsTicket=${await ticket("media")}`);
      await tab.opened;
      tab.socket.send(JSON.stringify({ type: "ack" }));
      tab.socket.send(new Uint8Array([7, 8]));
      await until(() => tab.received.length === 4);
      expect(tab.received).toEqual([[0xff, 0xd8, 1, 2], JSON.stringify({ type: "control", canOperate: true }), 'echo {"type":"ack"}', [7, 8]]);
      expect(Object.fromEntries(vm.opened[0]!.searchParams)).toEqual({
        threadId: "t1",
        tabId: "tab1",
        maxWidth: "800",
        maxHeight: "600",
        interactive: "false",
        wsTicket: "vm-media-ticket",
      });
      tab.socket.close();
    } finally {
      stop();
    }
  });

  test("keeps T3's close codes, and a tab on a VM that is not awake is gone", async () => {
    const vm = fakeT3Server();
    using _vm = vm.server;
    const { server, ticket, stop } = bridge({ vm1: new Backend("vm1", { url: vm.server.url.origin }, "vm-token", openSocket) });
    try {
      const gone = watchTab(server.url.origin, `threadId=t1&tabId=gone&wsTicket=${await ticket("media")}`);
      expect(await gone.closed).toEqual({ code: 4404, reason: "tab closed" });
      // t2 is vm2's, which is asleep: nothing reaches vm1.
      const asleep = watchTab(server.url.origin, `threadId=t2&tabId=tab1&wsTicket=${await ticket("media")}`);
      expect((await asleep.closed).code).toBe(4404);
      expect(vm.opened.map((url) => url.searchParams.get("threadId"))).toEqual(["t1"]);
    } finally {
      stop();
    }
  });

  test("needs a media ticket, which opens nothing else, and ends when the device is removed", async () => {
    const vm = fakeT3Server();
    using _vm = vm.server;
    const { server, ticket, gateway, deviceId, stop } = bridge({ vm1: new Backend("vm1", { url: vm.server.url.origin }, "vm-token", openSocket) });
    try {
      const rpcTicket = watchTab(server.url.origin, `threadId=t1&tabId=tab1&wsTicket=${await ticket("rpc")}`);
      // A refused upgrade, which T3 clients read as needing a new ticket.
      expect((await rpcTicket.closed).code).toBe(1006);
      const media = await ticket("media");
      const rpcSocket = await fetch(`${server.url.origin}/ws?orchestrationProtocol=2&wsTicket=${media}`);
      expect(rpcSocket.status).toBe(401);
      expect(vm.opened).toEqual([]);

      const tab = watchTab(server.url.origin, `threadId=t1&tabId=tab1&wsTicket=${await ticket("media")}`);
      await until(() => tab.received.length === 2);
      gateway.disconnect(deviceId);
      expect(await tab.closed).toEqual({ code: 1008, reason: "Device removed" });
    } finally {
      stop();
    }
  });
});

describe("local servers", () => {
  const listed = (sent: Wire[]) => sent.filter((frame) => frame._tag === "Chunk").map((frame) => (frame.values as Wire[])[0]!);

  test("are listed from every awake VM, on ports kept apart that stay across restarts", async () => {
    const vm1 = fakeVm([localServer(3000, { terminal: { threadId: "t1", terminalId: "term-1" } }), localServer(5173, { agent: { threadId: "t2" } })]);
    const vm2 = fakeVm([localServer(3000, { terminal: { threadId: "t1", terminalId: "term-1" }, agent: { threadId: "t2" } })]);
    const backends: Record<string, Backend | undefined> = {};
    const { hub, rpc, fleet } = setup(backends);
    const { sent, rpcClient } = client();
    const subscribe = { _tag: "Request", id: 1, tag: "subscribeDiscoveredLocalServers", payload: { configuredUrls: ["http://localhost:3000/app"] } };
    await rpc.handle(rpcClient, subscribe);
    expect(listed(sent)).toMatchObject([{ servers: [] }]);

    backends.vm1 = vm1.backend;
    fleet.emit("awake", "vm1");
    backends.vm2 = vm2.backend;
    fleet.emit("awake", "vm2");
    await Bun.sleep(0);
    expect(vm2.requests).toEqual([{ tag: "subscribeDiscoveredLocalServers", payload: { configuredUrls: ["http://localhost:3000/app"] } }]);
    // vm2's 3000 came second, and a VM's server is tied only to its own VM's threads.
    expect(listed(sent).at(-1)).toEqual({
      servers: [
        localServer(3000, { terminal: { threadId: "t1", terminalId: "term-1" } }),
        localServer(5173, { agent: null }),
        localServer(3000, { port: 20000, url: "http://localhost:20000", agent: { threadId: "t2" } }),
      ],
      scannedAt: "2026-12-13T10:00:00.000Z",
      configuredUrlProbing: true,
    });

    vm1.list([localServer(5173)]);
    delete backends.vm2;
    fleet.emit("offline", "vm2");
    expect(listed(sent).at(-1)!.servers).toEqual([localServer(5173)]);
    await rpc.handle(rpcClient, { _tag: "Interrupt", requestId: 1 });
    expect([vm1.interrupted(), vm2.interrupted()]).toEqual([1, 1]);

    // After a restart, with only vm2 awake, its server keeps the port it was given.
    delete backends.vm1;
    backends.vm2 = vm2.backend;
    const restarted = client();
    await new Rpc(hub, {} as never, {} as never, traffic, () => false).handle(restarted.rpcClient, subscribe);
    await Bun.sleep(0);
    expect((listed(restarted.sent).at(-1)!.servers as Wire[]).map((server) => [server.port, server.url])).toEqual([[20000, "http://localhost:20000"]]);
    hub.close();
  });

  test("a tab the VM renders opens its own server on the port it listens on", async () => {
    const vm1 = fakeVm([localServer(3000)]);
    const vm2 = fakeVm([localServer(3000)], {
      "preview.open": ({ threadId, url, runtime }: Wire) => ({ threadId, runtime, tabId: "tab1", navStatus: { _tag: "Loading", url, title: "" } }),
    });
    const { hub, rpc } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { rpcClient, sent } = client();
    // Gives the ports out, as a listing does: vm2's 3000 is 20000.
    expect(await rpc.localServers.target(20000)).toMatchObject({ vmId: "vm2", vmPort: 3000 });
    const open = (id: number, threadId: string, url: string, runtime?: string) =>
      rpc.handle(rpcClient, { _tag: "Request", id, tag: "preview.open", payload: { threadId, url, ...(runtime ? { runtime } : {}) } });
    await open(1, "t2", "http://localhost:20000/app?x=1", "server");
    await open(2, "t2", "localhost:20000/app", "server");
    // A desktop-hosted tab uses the public port through its tunnel.
    await open(3, "t2", "http://localhost:20000/", undefined);
    // The server runtime for t1 must open on vm2, inside a private preview namespace.
    await open(4, "t1", "http://localhost:20000/", "server");
    const opened = (vm: ReturnType<typeof fakeVm>) => vm.requests.filter((request) => request.tag === "preview.open").map((request) => (request.payload as Wire).url);
    expect(opened(vm2)).toEqual(["http://localhost:3000/app?x=1", "localhost:3000/app", "http://localhost:20000/", "http://localhost:3000/"]);
    expect(opened(vm1)).toEqual([]);
    expect(sent.map((frame) => (frame.exit as Wire)._tag)).toEqual(["Success", "Success", "Success", "Success"]);
    hub.close();
  });

  test("mapped configured URLs are probed only by their owner, and replies and events use public ports", async () => {
    const url = "http://[::1]:3000/app?q=1#part";
    const shown = "http://[::1]:20000/app?q=1#part";
    const navStatus = { _tag: "Success", url, title: url };
    const snapshot = { threadId: "t2", tabId: "tab1", runtime: "server", navStatus };
    const vm1 = fakeVm([localServer(3000)]);
    const vm2 = fakeVm([localServer(3000, { url })], {
      "preview.open": snapshot,
      "preview.resize": snapshot,
      "preview.adjust": snapshot,
      "preview.list": { sessions: [snapshot] },
    });
    const { hub, rpc } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { sent, rpcClient } = client();
    expect(await rpc.localServers.target(20000)).toMatchObject({ vmId: "vm2", vmPort: 3000 });
    const request = (id: number, tag: string, payload: Wire) => rpc.handle(rpcClient, { _tag: "Request", id, tag, payload });
    await request(1, "subscribeDiscoveredLocalServers", { configuredUrls: [shown, "http://localhost:3000/one"] });
    expect(vm1.requests.at(-1)?.payload).toEqual({ configuredUrls: ["http://localhost:3000/one"] });
    expect(vm2.requests.at(-1)?.payload).toEqual({ configuredUrls: [url] });
    expect(listed(sent).at(-1)?.servers).toMatchObject([{ port: 3000 }, { port: 20000, url: shown }]);
    const visible = { ...snapshot, navStatus: { ...navStatus, url: shown } };
    for (const tag of ["preview.open", "preview.resize", "preview.adjust", "preview.list"]) {
      await request(2, tag, { threadId: "t2", tabId: "tab1", runtime: "server", url: shown });
      expect(sent.at(-1)?.exit).toMatchObject({ _tag: "Success", value: tag === "preview.list" ? { sessions: [visible] } : visible });
    }
    await request(3, "preview.reportStatus", visible);
    expect(vm2.requests.at(-1)?.payload).toEqual(visible);
    await request(4, "subscribePreviewEvents", {});
    vm2.push([
      { ...event("t2"), snapshot },
      { ...event("t2", "failed"), url, title: url },
    ]);
    expect(sent.slice(-2).map((frame) => frame.values)).toMatchObject([[{ type: "opened", snapshot: visible }], [{ type: "failed", url: shown, title: url }]]);
    hub.close();
  });

  test("a newly connected VM must list the server again before a tunnel can reach it", async () => {
    const backends = { vm1: fakeVm([localServer(3000)]).backend };
    const { rpc, hub } = setup(backends);
    expect(await rpc.localServers.target(3000)).toMatchObject({ vmId: "vm1" });
    backends.vm1 = fakeVm().backend;
    expect(await rpc.localServers.target(3000)).toBeNull();
    hub.close();
  });

  test("a server is stopped only with the tunnel's scope, and only on its own VM while that process runs it", async () => {
    const vm1 = fakeVm([localServer(3000)]);
    const vm2 = fakeVm([localServer(3000)]);
    const { hub, rpc } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { sent, rpcClient } = client();
    const stop = (id: number, port: number, pid: number) => rpc.handle(rpcClient, { _tag: "Request", id, tag: "preview.stopLocalServer", payload: { port, pid } });
    const error = (id: number) => (sent.find((frame) => frame.requestId === id)!.exit as { cause: { error: Wire }[] }).cause[0]!.error;

    await withTunnelScope(false, () => stop(1, 3000, 3001));
    expect(error(1)).toEqual({
      _tag: "EnvironmentAuthorizationError",
      message: "The authenticated token is missing required scope: terminal:operate.",
      requiredScope: "terminal:operate",
      requiredPermission: "terminal:operate",
    });
    await withTunnelScope(true, async () => {
      await stop(2, 20000, 3001);
      await stop(3, 20000, 999);
      await stop(4, 4000, 4001);
      await Bun.sleep(0);
    });
    const stops = (vm: ReturnType<typeof fakeVm>) => vm.requests.filter((request) => request.tag === "preview.stopLocalServer").map((request) => request.payload);
    expect(stops(vm2)).toEqual([{ pid: 3001, port: 3000 }]);
    expect(stops(vm1)).toEqual([]);
    expect(sent.find((frame) => frame.requestId === 2)).toMatchObject({ exit: { _tag: "Success", value: { from: "preview.stopLocalServer" } } });
    expect([error(3), error(4)]).toEqual([
      { _tag: "PreviewStopLocalServerError", reason: "not-found" },
      { _tag: "PreviewStopLocalServerError", reason: "not-found" },
    ]);
    hub.close();
  });

  test("interrupting a stop during discovery leaves the server running", async () => {
    const vm = fakeVm([localServer(3000)]);
    const { hub, rpc } = setup({ vm1: vm.backend });
    const { sent, rpcClient } = client();
    await withTunnelScope(true, async () => {
      const pending = rpc.handle(rpcClient, { _tag: "Request", id: 1, tag: "preview.stopLocalServer", payload: { port: 3000, pid: 3001 } });
      await rpc.handle(rpcClient, { _tag: "Interrupt", requestId: 1 });
      await pending;
    });
    expect(vm.requests.map((request) => request.tag)).toEqual(["subscribeDiscoveredLocalServers"]);
    expect(sent).toEqual([]);
    hub.close();
  });

  test("clients use the tunnel only while VM Bridge grants its scope", async () => {
    const { store, fleet, hub } = setup({});
    hub.close();
    store.saveSnapshot("vm1", "config", {
      environment: { orchestrationProtocolVersion: 2, capabilities: { localServerStop: true } },
      providers: [],
      settings: { enablePreviewTunnel: true },
    });
    const configured = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
    expect(await withTunnelScope(false, async () => configured.config().settings)).toMatchObject({ enablePreviewTunnel: false });
    expect(await withTunnelScope(true, async () => configured.config().settings)).toMatchObject({ enablePreviewTunnel: true });
    expect(await withTunnelScope(false, async () => configured.descriptor().capabilities)).toMatchObject({ localServerStop: false });
    expect(await withTunnelScope(true, async () => configured.descriptor().capabilities)).toMatchObject({ localServerStop: true });
    configured.close();
  });
});

describe("loopback tunnel", () => {
  const text = (bytes: string | number[] | undefined) => new TextDecoder().decode(new Uint8Array(bytes as number[]));

  test("reaches the listed server on its own VM and port, opens a burst with one ticket, and ends with the VM or device", async () => {
    const vmA = fakeT3Server([3000]);
    const vmB = fakeT3Server([3000]);
    using _a = vmA.server;
    using _b = vmB.server;
    await withTunnelScope(true, async () => {
      const { server, ticket, gateway, hub, deviceId, stop } = bridge({
        vm1: tunnelVm("vm1", vmA.server.url.origin, [localServer(3000)]),
        vm2: tunnelVm("vm2", vmB.server.url.origin, [localServer(3000)]),
      });
      try {
        const media = await ticket("media");
        const onB = watchTab(server.url.origin, `port=20000&wsTicket=${media}`, "/api/preview/tunnel");
        // The VM's server speaks first.
        await until(() => onB.received.length === 1);
        expect(text(onB.received[0])).toBe("port 3000");
        onB.socket.send(new Uint8Array([1, 2, 3]));
        await until(() => onB.received.length === 2);
        expect(onB.received[1]).toEqual([1, 2, 3]);
        expect([vmA.tunnels, vmB.tunnels]).toEqual([[], [3000]]);

        const onA = watchTab(server.url.origin, `port=3000&wsTicket=${media}`, "/api/preview/tunnel");
        const another = watchTab(server.url.origin, `port=3000&wsTicket=${media}`, "/api/preview/tunnel");
        await until(() => onA.received.length === 1 && another.received.length === 1);
        expect([vmA.tunnels, vmB.tunnels]).toEqual([[3000, 3000], [3000]]);

        hub.fleet.emit("offline", "vm2");
        expect(await onB.closed).toEqual({ code: 1001, reason: "The VM went to sleep" });
        gateway.disconnect(deviceId);
        expect(await onA.closed).toEqual({ code: 1008, reason: "Device removed" });
        expect(await another.closed).toEqual({ code: 1008, reason: "Device removed" });
      } finally {
        stop();
      }
    });
  });

  test("reads no more from the VM while a slow client has enough to take in", () => {
    const calls: string[] = [];
    const vm = Object.assign(new EventTarget(), {
      isPaused: false,
      pause: () => (calls.push("pause"), (vm.isPaused = true)),
      resume: () => (calls.push("resume"), !(vm.isPaused = false)),
      send: () => {},
      close: () => void calls.push("close"),
    });
    let waiting = 0;
    const { viewer, end } = tunnelRelay(vm as unknown as WebSocket, () => {});
    viewer.opened({ send: () => 1, getBufferedAmount: () => waiting, close: () => {} });
    const arrives = () => vm.dispatchEvent(new MessageEvent("message", { data: new Uint8Array([1]) }));
    arrives();
    expect(calls).toEqual([]);
    waiting = 2 * 1024 * 1024;
    arrives();
    viewer.drained();
    expect(calls).toEqual(["pause"]);
    waiting = 1024;
    viewer.drained();
    viewer.drained();
    expect(calls).toEqual(["pause", "resume"]);
    // Paused, the VM's side would never see that it was closed.
    end(1000, "");
    expect(calls).toEqual(["pause", "resume", "resume", "close"]);
  });

  test("ends rather than leave out bytes a slow client has no room for", () => {
    const vm = Object.assign(new EventTarget(), { send: () => {}, close: () => {} }) as unknown as WebSocket;
    const closed: unknown[] = [];
    let room = true;
    const { viewer } = tunnelRelay(vm, () => {});
    viewer.opened({ send: () => (room ? 1 : 0), close: (...how) => closed.push(how) });
    vm.dispatchEvent(new MessageEvent("message", { data: new Uint8Array([1]) }));
    expect(closed).toEqual([]);
    room = false;
    vm.dispatchEvent(new MessageEvent("message", { data: new Uint8Array([2]) }));
    expect(closed).toEqual([[1011, "Too much waits for this connection"]]);
  });

  test("is refused without the scope, a media ticket, an upgrade or a server an awake VM lists", async () => {
    const vm = fakeT3Server([3000, 4000]);
    using _vm = vm.server;
    const { ticket, gateway, hub, backends, stop } = bridge({ vm1: tunnelVm("vm1", vm.server.url.origin, [localServer(3000)]) });
    using refused = spyOn(hub.traffic, "refused");
    const ask = async (query: string, headers: Record<string, string> = { upgrade: "websocket" }) =>
      (await gateway.fetch(new Request(`http://bridge/api/preview/tunnel?${query}`, { headers }), () => null, () => null))!;
    try {
      const media = await ticket("media");
      const unscoped = await withTunnelScope(false, () => ask(`port=3000&wsTicket=${media}`));
      expect(unscoped.status).toBe(403);
      expect(await unscoped.json()).toMatchObject({ code: "insufficient_scope", requiredScope: "terminal:operate" });

      await withTunnelScope(true, async () => {
        expect((await ask(`port=3000&wsTicket=${await ticket("rpc")}`)).status).toBe(401);
        expect((await ask(`port=3000&wsTicket=${media}`, {})).status).toBe(400);
        expect((await ask(`port=0&wsTicket=${media}`)).status).toBe(400);
        expect(refused).toHaveBeenCalled();
        refused.mockClear();
        // 4000 listens on the VM, but the VM does not list it.
        const unlisted = await ask(`port=4000&wsTicket=${media}`);
        expect([unlisted.status, unlisted.headers.get("x-t3-tunnel-port-refused")]).toEqual([404, "1"]);

        delete backends.vm1;
        hub.fleet.emit("offline", "vm1");
        const asleep = await ask(`port=3000&wsTicket=${media}`);
        expect([asleep.status, asleep.headers.get("x-t3-tunnel-port-refused")]).toEqual([404, "1"]);
        expect(refused).not.toHaveBeenCalled();
      });
      expect(vm.tunnels).toEqual([]);
    } finally {
      stop();
    }
  });
});

describe("cross-VM server tabs", () => {
  const publicUrl = "http://localhost:20000/app?q=1#part";
  const nativeUrl = "http://localhost:3000/app?q=1#part";
  const open = { threadId: "t1", runtime: "server", url: publicUrl, profileId: "work" };
  const snapshot = (threadId: string) => ({
    threadId, tabId: "tab1", runtime: "server", navStatus: { _tag: "Loading", url: nativeUrl, title: "" },
  });
  const withTabs = () => fakeVm([localServer(3000)], {
    "preview.open": ({ threadId }: Wire) => snapshot(String(threadId)),
    "preview.adjust": ({ threadId }: Wire) => snapshot(String(threadId)),
    "preview.list": ({ threadId }: Wire) => ({ sessions: [snapshot(String(threadId)), snapshot("wrong")], serverEpoch: "e", revision: 91 }),
    "preview.close": () => null,
  });

  test("merges native tabs, events and popups without sharing another thread's tab or revision", async () => {
    const one = withTabs();
    const two = withTabs();
    const { hub, rpc, store } = setup({ vm1: one.backend, vm2: two.backend });
    const { rpcClient, sent } = client();
    const request = async (id: number, tag: string, payload: Wire, gateway = rpc) => {
      await gateway.handle(rpcClient, { _tag: "Request", tag, id, payload });
      return (sent.find((frame) => frame.requestId === id)?.exit as Wire)?.value as Wire;
    };
    await rpc.localServers.target(20000);
    await request(1, "subscribePreviewEvents", {});
    const opened = await request(2, "preview.open", open);
    const remote = (two.requests.at(-1)?.payload as Wire).threadId as string;
    expect(remote).not.toBe("t1");
    expect(store.threadVm(remote)).toBeNull();
    expect(two.requests.at(-1)?.payload).toEqual({ ...open, threadId: remote, url: nativeUrl });
    const tabId = opened.tabId as string;
    expect(tabId).not.toBe("tab1");
    expect(tabId.length).toBeLessThanOrEqual(128);
    expect(opened).toMatchObject({ threadId: "t1", navStatus: { url: publicUrl } });
    const list = await request(3, "preview.list", { threadId: "t1" });
    expect(list.sessions).toEqual([snapshot("t1"), opened]);
    two.push([
      { ...event("t1"), snapshot: snapshot("t1") },
      { ...event(remote), snapshot: snapshot("t2") },
      { ...event(remote, "navigated"), snapshot: snapshot(remote) },
      { ...event(remote), tabId: "popup", snapshot: { ...snapshot(remote), tabId: "popup", openerTabId: "tab1" } },
    ]);
    const events = sent.flatMap((frame) => (frame.values ?? []) as Wire[]);
    expect(events).toMatchObject([
      { type: "navigated", threadId: "t1", tabId, snapshot: opened, serverEpoch: list.serverEpoch },
      { threadId: "t1", snapshot: { openerTabId: tabId }, serverEpoch: list.serverEpoch },
    ]);
    expect(Number(events[1]?.revision)).toBeGreaterThan(Number(events[0]?.revision));
    expect(Number(events[0]?.revision)).toBeGreaterThan(Number(list.revision));
    const restarted = new Rpc(hub, {} as never, {} as never, traffic, () => false);
    expect(await request(4, "preview.adjust", { threadId: "t1", tabId, zoomFactor: 1 }, restarted)).toEqual(opened);
    expect(two.requests.at(-1)).toEqual({ tag: "preview.adjust", payload: { threadId: remote, tabId: "tab1", zoomFactor: 1 } });
    await request(5, "preview.close", { threadId: "t2", tabId }, restarted);
    expect(two.requests.at(-1)?.tag).toBe("preview.adjust");
    expect(restarted.previews.resolve("t1", tabId)?.vmId).toBe("vm2");
    await request(6, "preview.close", { threadId: "t1" }, restarted);
    expect(restarted.previews.resolve("t1", tabId)).toBeUndefined();
    expect(two.requests.at(-1)).toEqual({ tag: "preview.close", payload: { threadId: remote } });
    expect(one.requests.at(-1)).toEqual({ tag: "preview.close", payload: { threadId: "t1" } });
    store.setThreadVm("t1", "vm2");
    expect(rpc.previews.resolve("t1", tabId)).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain(remote);
    hub.close();
  });

  test("routes the viewer and picker through the native tab, with no fallback to the wrong port or thread", async () => {
    const uploads: string[] = [];
    const vm = fakeT3Server([], async (request) => {
      uploads.push(new URL(request.url).search);
      return new Response(null, { status: 204 });
    });
    using _vm = vm.server;
    const backend = new Backend("vm2", { url: vm.server.url.origin }, "vm-token", openSocket);
    backend.request = withTabs().request;
    const { server, hub, rpc, ticket, stop, backends } = bridge({ vm1: withTabs().backend, vm2: backend });
    try {
      const { rpcClient, sent } = client();
      await rpc.localServers.target(20000);
      await rpc.handle(rpcClient, { _tag: "Request", tag: "preview.open", id: 1, payload: open });
      const { tabId } = (sent[0]?.exit as { value: { tabId: string } }).value;
      const query = `tabId=${tabId}&wsTicket=${await ticket("media")}`;
      const wrong = watchTab(server.url.origin, `threadId=t2&${query}`);
      expect((await wrong.closed).code).toBe(4404);
      const viewer = watchTab(server.url.origin, `threadId=t1&${query}`);
      await until(() => viewer.received.length === 2);
      const { threadId } = Object.fromEntries(vm.opened[0]!.searchParams);
      expect(vm.opened[0]!.searchParams.get("tabId")).toBe("tab1");
      expect(threadId).not.toBe("t1");
      viewer.socket.send(JSON.stringify({ type: "navigate", url: "http://localhost:3000/wrong" }));
      viewer.socket.send(JSON.stringify({ type: "navigate", url: publicUrl }));
      await until(() => viewer.received.length === 3);
      expect(viewer.received.at(-1)).toBe('echo ' + JSON.stringify({ type: "navigate", url: nativeUrl }));
      const upload = (thread: string) => fetch(`${server.url.origin}/api/preview-stream/upload?threadId=${thread}&${query}&chooser=choose`, {
        method: "POST", body: new FormData(),
      });
      expect((await upload("t2")).status).toBe(409);
      expect((await upload("t1")).status).toBe(204);
      expect(uploads).toEqual([`?threadId=${threadId}&tabId=tab1&chooser=choose`]);
      const download = (thread: string) =>
        fetch(`${server.url.origin}/api/preview-stream/download?threadId=${thread}&${query}&id=file&extra=discard`);
      expect((await download("t2")).status).toBe(404);
      const file = await download("t1");
      expect(await file.text()).toBe(`?threadId=${threadId}&tabId=tab1&id=file`);
      expect(file.headers.get("content-disposition")).toBe("attachment; filename=test.txt");
      expect(file.headers.has("set-cookie")).toBe(false);
      hub.store.updateVm("vm2", { state: "starting" });
      delete backends.vm2;
      hub.emit("offline", "vm2");
      expect((await viewer.closed).code).toBe(1011);
      expect((await watchTab(server.url.origin, `threadId=t1&${query}`).closed).code).toBe(1011);
      hub.store.updateVm("vm2", { state: "ready" });
      backends.vm2 = new Backend("vm2", { url: vm.server.url.origin }, "vm-token", openSocket);
      hub.emit("awake", "vm2");
      const resumed = watchTab(server.url.origin, `threadId=t1&${query}`);
      await until(() => resumed.received.length === 2);
      expect(vm.opened[1]?.searchParams.get("threadId")).toBe(threadId!);
      hub.store.setThreadVm("t1", "vm2");
      hub.emit("shell");
      expect((await resumed.closed).code).toBe(4404);
    } finally {
      stop();
    }
  });

  test("refuses stale, reserved, unscoped and interrupted mappings without forwarding the URL", async () => {
    const one = withTabs();
    const two = withTabs();
    const backends = { vm1: one.backend, vm2: two.backend };
    const { rpc, hub } = setup(backends);
    hub.settings.set("previewPorts", [{ port: 20000, vmId: "vm2", vmPort: 3000, seenAt: Date.now() }]);
    const { rpcClient, sent } = client();
    const request = (id: number) => rpc.handle(rpcClient, { _tag: "Request", id, tag: "preview.open", payload: open });
    await withTunnelScope(false, () => request(1));
    const pending = request(2);
    await rpc.handle(rpcClient, { _tag: "Interrupt", requestId: 2 });
    await pending;
    hub.settings.set("peerRoutes", [{ source: "vm2", port: 3000, environmentId: "env", target: "local" }]);
    await request(3);
    hub.settings.set("peerRoutes", []);
    const replacement = fakeVm();
    backends.vm2 = replacement.backend;
    await request(4);
    expect(sent.map((frame) => [frame.requestId, (frame.exit as Wire)._tag])).toEqual([[1, "Failure"], [3, "Failure"], [4, "Failure"]]);
    expect([...one.requests, ...two.requests, ...replacement.requests].some((item) => item.tag === "preview.open")).toBe(false);
    hub.close();
  });
});

describe("profile recovery", () => {
  test("keeps the full union across restarts, splits into native reports and closes unused sockets", async () => {
    const vm = fakeVm();
    const extra = fakeVm();
    let closed = 0;
    vm.backend.connectViewer = async () => extra.backend;
    extra.backend.close = async () => { closed++; };
    const { hub, fleet, store } = setup({ vm1: vm.backend });
    const a = client().rpcClient.cancels;
    const b = client().rpcClient.cancels;
    const profiles = Array.from({ length: 24 }, (_, i) => ({ id: "p" + i, name: "Profile " + i, kind: "persistent" }));
    const report = { profiles, defaultProfileId: "p0", recordingFrameRate: 60 };
    await hub.previewProfiles.report(a, report);
    const work = { id: "work", name: "Work", kind: "persistent" };
    await hub.previewProfiles.report(b, { profiles: [work], defaultProfileId: "work" });
    expect(extra.requests.at(-1)?.payload).toEqual({ ...report, defaultProfileId: "work" });
    expect(vm.requests.at(-1)?.payload).toEqual({ profiles: [work], defaultProfileId: "work", recordingFrameRate: 60 });
    await expect(async () => hub.previewProfiles.report(a, { ...report, profiles: [...profiles, work] })).toThrow();
    hub.previewProfiles.disconnect(b);
    await until(() => closed === 1 && vm.requests.at(-1)?.payload !== undefined && (vm.requests.at(-1)?.payload as Wire).defaultProfileId === "p0");
    hub.previewProfiles.disconnect(a);
    hub.close();
    const next = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
    await next.previewProfiles.send(vm.backend);
    expect(extra.requests).toHaveLength(2);
    expect(vm.requests.at(-1)?.payload).toEqual({ profiles: [work], defaultProfileId: "work", recordingFrameRate: 60 });
    next.close();
  });

  test("persists a rejected clear and retries only unfinished VMs on reconnect", async () => {
    const one = fakeVm();
    const two = fakeVm();
    const { hub, store, fleet } = setup({ vm1: one.backend, vm2: two.backend });
    two.backend.call = async () => { throw new Error("offline"); };
    expect(await hub.previewProfiles.clear("work")).toBe(false);
    expect(hub.settings.get("previewClears")).toEqual([{ vmId: "vm2", profileId: "work" }]);
    hub.close();
    const next = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
    const retry = fakeVm();
    await Promise.all([next.previewProfiles.clearPending("vm2", retry.backend), next.previewProfiles.clearPending("vm2", retry.backend)]);
    expect(retry.requests).toEqual([{ tag: "preview.clearProfile", payload: { profileId: "work" } }]);
    expect(next.settings.get("previewClears")).toEqual([]);
    next.close();
  });
});
