import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { hashToken } from "../src/auth/tokens.ts";
import { Clients } from "../src/auth/clients.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { isT3Path, T3Gateway } from "../src/gateway/http.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const unmeasured = { get: () => null, lastDisk: () => null };

/** A VM's T3 server: answers each request with `answer`, and records what reaches it and what is interrupted. */
function fakeVm(answer: (tag: string, payload: Wire) => unknown = (tag, payload) => ({ from: tag, payload })) {
  const requests: { tag: string; payload: Wire }[] = [];
  const interrupted: string[] = [];
  const backend = {
    request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
      requests.push({ tag, payload });
      queueMicrotask(() => handler({ _tag: "Exit", requestId: "vm-serial", exit: { _tag: "Success", value: answer(tag, payload) } }));
      return () => interrupted.push(tag);
    },
    call: async (tag: string, payload: Wire) => {
      requests.push({ tag, payload });
      return answer(tag, payload);
    },
  } as unknown as Backend;
  return { backend, requests, interrupted };
}

function setup(backends: Record<string, Backend | undefined>, settings: Record<string, Wire> = {}) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const id of ["vm1", "vm2", "vm3"]) store.insertVm({ id, provider: "instabox", name: id, size: "4x8", state: "ready", createdAt: 0 });
  for (const [id, value] of Object.entries(settings)) store.saveSnapshot(id, "config", { settings: value });
  store.setThreadVm("thread-a", "vm1");
  store.setThreadVm("Thread One", "vm2");
  const woken: string[] = [];
  let leases = 0;
  let wake: Promise<void> = Promise.resolve();
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends[id],
    connected: () => Object.keys(backends).filter((id) => backends[id]),
    join: () => undefined,
    ensure: async (id: string) => {
      woken.push(id);
      await wake;
      return backends[id];
    },
    lease: () => {
      leases++;
      let released = false;
      return () => {
        if (!released) leases--;
        released = true;
      };
    },
    machineAway: () => false,
    refusal: () => null,
  }) as unknown as Fleet;
  const recorded: Wire[] = [];
  const traffic = { record: (entry: Wire) => recorded.push(entry), refused: () => {} } as unknown as Traffic;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  const clients = new Clients(store.db);
  const gateway = new T3Gateway(hub, rpc, clients);
  const sent: Wire[] = [];
  const client = { clientId: "c1", cancels: new Map<string, () => void>(), send: (frame: Wire) => sent.push(frame), open: () => true } satisfies RpcClient;
  let id = 0;
  const request = (tag: string, payload: Wire) => {
    const requestId = ++id;
    return { requestId, handled: rpc.handle(client, { _tag: "Request", id: requestId, tag, payload }) };
  };
  const call = async (tag: string, payload: Wire) => {
    const { requestId, handled } = request(tag, payload);
    await handled;
    for (let tries = 0; tries < 20 && !sent.some((frame) => frame.requestId === requestId); tries++) await Bun.sleep(0);
    return sent.find((frame) => frame.requestId === requestId)!.exit as Wire;
  };
  const fetch = (path: string, init?: RequestInit) => gateway.fetch(new Request(`http://bridge${path}`, init), () => null, () => null) as Promise<Response>;
  const close = () => {
    gateway.close();
    hub.close();
  };
  return {
    store,
    hub,
    clients,
    client,
    sent,
    request,
    call,
    fetch,
    close,
    woken,
    recorded,
    leases: () => leases,
    interrupt: (requestId: number) => rpc.handle(client, { _tag: "Interrupt", requestId }),
    holdWake: () => {
      const gate = Promise.withResolvers<void>();
      wake = gate.promise;
      return gate.resolve;
    },
  };
}

const value = (exit: Wire) => (exit as { value: Wire }).value;
const error = (exit: Wire) => (exit as { cause: { error: Wire }[] }).cause[0]!.error;

describe("MCP apps and agent tools through VM Bridge", () => {
  test("an MCP app's call reaches only its thread's VM, untouched both ways, and the log keeps none of it", async () => {
    const result = { content: [{ type: "text", text: "secret-result" }], structuredContent: { cwd: "/workspace/repo", link: "t3-thread://v2/env1/t" } };
    const vm1 = fakeVm(() => result);
    const vm2 = fakeVm();
    const { call, close, recorded, leases } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    // Arguments that look like routing keys and paths, naming a thread on another VM.
    const payload = { threadId: "thread-a", itemId: "item-1", name: "draw", arguments: { threadId: "Thread One", cwd: "/projects/p1/src", token: "secret-arg" } };
    const exit = await call("mcpApps.callTool", payload);
    expect(value(exit)).toEqual(result);
    expect(vm1.requests).toEqual([{ tag: "mcpApps.callTool", payload }]);
    expect(vm2.requests).toEqual([]);
    expect(leases()).toBe(0);
    expect(recorded.at(-1)).toMatchObject({ operation: "mcpApps.callTool", vmId: "vm1", status: "ok" });
    expect(JSON.stringify(recorded)).not.toContain("secret");
    close();
  });

  test("an MCP app on a sleeping VM is told its session stopped without waking it, and an unknown thread has no app", async () => {
    const { store, call, close, woken } = setup({});
    store.updateVm("vm1", { state: "sleeping" });
    for (const tag of ["mcpApps.toolInfo", "mcpApps.readResource", "mcpApps.callTool"]) {
      expect(error(await call(tag, { threadId: "thread-a", itemId: "item-1", name: "draw", uri: "ui://app" }))).toEqual({
        _tag: "McpAppRequestError",
        threadId: "thread-a",
        reason: "session-stopped",
      });
    }
    expect(error(await call("mcpApps.toolInfo", { threadId: "nowhere", itemId: "item-1", name: "draw" }))).toMatchObject({ reason: "not-an-app" });
    expect(woken).toEqual([]);
    close();
  });

  test("an MCP app's read waits for a VM that is reconnecting", async () => {
    const vm1 = fakeVm(() => ({ callable: true, readOnly: true }));
    const backends: Record<string, Backend | undefined> = {};
    const { store, call, close, woken } = setup(backends);
    store.updateVm("vm1", { state: "starting" });
    backends.vm1 = undefined;
    const pending = call("mcpApps.toolInfo", { threadId: "thread-a", itemId: "item-1", name: "draw" });
    backends.vm1 = vm1.backend;
    expect(value(await pending)).toEqual({ callable: true, readOnly: true });
    expect(woken).toEqual(["vm1"]);
    close();
  });

  test("an MCP app's note wakes its VM, and an interrupt during the wake sends nothing and lets the VM go", async () => {
    const vm1 = fakeVm(() => null);
    const backends: Record<string, Backend | undefined> = {};
    const { store, request, call, close, woken, leases, interrupt, holdWake, sent } = setup(backends);
    store.updateVm("vm1", { state: "sleeping" });
    const note = { threadId: "thread-a", itemId: "item-1", conversationThreadId: "thread-a", content: [{ type: "text", text: "zoom 3" }] };

    // A note for a conversation on another VM is refused there and then.
    expect(error(await call("mcpApps.updateModelContext", { ...note, conversationThreadId: "Thread One" }))).toMatchObject({ reason: "not-an-app" });
    expect(woken).toEqual([]);

    const resume = holdWake();
    const { requestId, handled } = request("mcpApps.updateModelContext", note);
    await Bun.sleep(0);
    expect(woken).toEqual(["vm1"]);
    expect(leases()).toBe(1);
    await interrupt(requestId);
    expect(leases()).toBe(0);
    backends.vm1 = vm1.backend;
    resume();
    await handled;
    expect(vm1.requests).toEqual([]);
    expect(sent.some((frame) => frame.requestId === requestId)).toBe(false);

    // Not interrupted, the note reaches the VM once it is up.
    expect(value(await call("mcpApps.updateModelContext", note))).toBeNull();
    expect(vm1.requests).toEqual([{ tag: "mcpApps.updateModelContext", payload: note }]);
    expect(leases()).toBe(0);
    close();
  });

  test("an interrupted MCP tool call is interrupted on the VM too", async () => {
    const requests: Wire[] = [];
    let stopped = false;
    const vm1 = {
      request: (_tag: string, payload: Wire) => {
        requests.push(payload);
        return () => (stopped = true);
      },
    } as unknown as Backend;
    const { request, close, leases, interrupt } = setup({ vm1 });
    const { requestId, handled } = request("mcpApps.callTool", { threadId: "thread-a", itemId: "item-1", name: "slow", arguments: {} });
    await handled;
    expect(requests).toHaveLength(1);
    expect(leases()).toBe(1);
    await interrupt(requestId);
    expect(stopped).toBe(true);
    expect(leases()).toBe(0);
    close();
  });

  test("interrupting server discovery cancels every pending VM read and sends no late result", async () => {
    const first = fakeVm();
    const second = fakeVm();
    first.backend.call = Backend.prototype.call;
    second.backend.call = Backend.prototype.call;
    const { request, interrupt, sent, close } = setup({ vm1: first.backend, vm2: second.backend });
    const { requestId, handled } = request("tools.agentMcpServers", {});
    await interrupt(requestId);
    await handled;
    expect(first.interrupted).toEqual(["tools.agentMcpServers"]);
    expect(second.interrupted).toEqual(["tools.agentMcpServers"]);
    expect(sent).toEqual([]);
    close();
  });

  test("tools.list wakes only its thread owner and handles a cancelled wake", async () => {
    const list = { mcpServers: [{ name: "docs", summary: "npx docs", definedBy: "settings", settingsEnabled: true, enabled: true }], skills: [] };
    const vm1 = fakeVm(() => list);
    const vm2 = fakeVm(() => list);
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { call, close, woken, store, leases, holdWake, request, interrupt, sent } = setup(backends);
    store.updateVm("vm2", { state: "sleeping" });
    expect(value(await call("tools.list", { threadId: "thread-a" }))).toEqual(list);
    expect(vm1.requests).toEqual([{ tag: "tools.list", payload: { threadId: "thread-a" } }]);
    expect(error(await call("tools.list", { threadId: "nowhere" }))).toEqual({ _tag: "AgentToolsListError", message: "Couldn't read thread nowhere." });
    expect(woken).toEqual([]);
    const resume = holdWake();
    const input = { threadId: "Thread One" };
    const cancelled = request("tools.list", input);
    const pending = call("tools.list", input);
    expect(leases()).toBe(2);
    await interrupt(cancelled.requestId);
    expect(leases()).toBe(1);
    backends.vm2 = vm2.backend;
    resume();
    await cancelled.handled;
    expect(value(await pending)).toEqual(list);
    expect(sent.some((frame) => frame.requestId === cancelled.requestId)).toBeFalse();
    expect(woken).toEqual(["vm2", "vm2"]);
    expect(vm2.requests).toEqual([{ tag: "tools.list", payload: input }]);
    expect(leases()).toBe(0);
    close();
  });

  test("MCP servers agents load are merged across awake VMs", async () => {
    const server = (project: string) => ({
      name: "docs",
      transport: { type: "stdio", command: "npx", args: ["docs"] },
      valuesToEnter: [],
      dropped: [],
      sources: [
        { agent: "Claude", driver: "claudeAgent", file: "~/.claude.json" },
        { agent: "Codex", driver: "codex", file: ".codex/config.toml", project },
      ],
    });
    const vm1 = fakeVm(() => ({ servers: [server("/workspace/one")] }));
    const vm2 = fakeVm(() => ({ servers: [server("/workspace/two"), { ...server("/workspace/two"), name: "other" }] }));
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend, vm2: vm2.backend };
    const { call, close, woken, store } = setup(backends);
    const { servers } = value(await call("tools.agentMcpServers", {})) as { servers: { name: string; sources: Wire[] }[] };
    expect(servers.map((entry) => entry.name)).toEqual(["docs", "other"]);
    expect(servers[0]!.sources).toEqual([
      { agent: "Claude", driver: "claudeAgent", file: "~/.claude.json" },
      { agent: "Codex", driver: "codex", file: ".codex/config.toml", project: "/vms/vm1/workspace/one" },
      { agent: "Codex", driver: "codex", file: ".codex/config.toml", project: "/vms/vm2/workspace/two" },
    ]);
    backends.vm1 = backends.vm2 = undefined;
    store.updateVm("vm2", { state: "sleeping" });
    expect(value(await call("tools.agentMcpServers", {})).servers).toEqual(servers);
    store.updateVm("vm2", { state: "gone" });
    expect(value(await call("tools.agentMcpServers", {})).servers).toHaveLength(1);
    expect(woken).toEqual([]);
    expect([...vm1.requests, ...vm2.requests].map((entry) => entry.tag)).toEqual(["tools.agentMcpServers", "tools.agentMcpServers"]);
    close();
  });
});

/** An 11 byte PNG header, and the IDs T3's own `createDeterministicAttachmentId` gives it at places 0 and 1 of message-1 in "Thread One". */
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const pngDataUrl = "data:image/png;base64,iVBORw0KGgoBAgM=";
const t3Ids = ["thread-one-3e8c7774-05f7-9b90-c4ff-0dd0f052097f", "thread-one-82ef8dda-6709-2d03-04cb-8f3cb7841d4f"];

/** T3's answer to `assets.persistChatAttachments` for "Thread One"'s message-1. */
const persisted = (payload: Wire) => ({
  attachments: (payload.attachments as Wire[]).map(({ name, mimeType, sizeBytes }, index) => ({ type: "image", id: t3Ids[index], name, mimeType, sizeBytes })),
});

describe("images sent inline through VM Bridge", () => {
  const image = (name: string, dataUrl = pngDataUrl, sizeBytes = png.byteLength) => ({ type: "image", name, mimeType: "image/png", sizeBytes, dataUrl });

  test("a connected VM gets them as sent", async () => {
    const vm1 = fakeVm((_, payload) => persisted(payload));
    const { call, close } = setup({ vm1: vm1.backend });
    const payload = { threadId: "thread-a", messageId: "message-1", attachments: [image("a.png")] };
    expect((await call("assets.persistChatAttachments", payload))._tag).toBe("Success");
    expect(vm1.requests).toEqual([{ tag: "assets.persistChatAttachments", payload }]);
    close();
  });

  test("for a sleeping VM they are held under T3's IDs, and the VM the message goes to stores them under the same IDs", async () => {
    const vm2 = fakeVm((tag, payload) => (tag === "assets.persistChatAttachments" ? persisted(payload) : { sequence: 7 }));
    const backends: Record<string, Backend | undefined> = {};
    const { store, call, fetch, close, woken } = setup(backends);
    store.updateVm("vm2", { state: "sleeping" });
    const exit = await call("assets.persistChatAttachments", { threadId: "Thread One", messageId: "message-1", attachments: [image("a.png"), image("b.png")] });
    const attachments = value(exit).attachments as Wire[];
    expect(attachments).toEqual([
      { type: "image", id: t3Ids[0], name: "a.png", mimeType: "image/png", sizeBytes: png.byteLength },
      { type: "image", id: t3Ids[1], name: "b.png", mimeType: "image/png", sizeBytes: png.byteLength },
    ]);
    // The message comes next, so its VM starts waking.
    expect(woken).toEqual(["vm2"]);

    // The composer shows them from VM Bridge meanwhile.
    const url = value(await call("assets.createUrl", { resource: { _tag: "attachment", attachmentId: t3Ids[0] } })).relativeUrl as string;
    expect(url).toBe(`/api/assets/upload.${t3Ids[0]}/a.png`);
    const held = await fetch(url);
    expect(held.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await held.arrayBuffer())).toEqual(png);

    backends.vm2 = vm2.backend;
    store.updateVm("vm2", { state: "ready" });
    const message = { type: "message.dispatch", commandId: "cmd1", threadId: "Thread One", message: { messageId: "message-1", text: "look", attachments } };
    expect((await call("orchestration.dispatchCommand", message))._tag).toBe("Success");
    const [stored, dispatched] = vm2.requests;
    expect(stored!.tag).toBe("assets.persistChatAttachments");
    expect(stored!.payload).toEqual({ threadId: "Thread One", messageId: "message-1", attachments: [image("a.png"), image("b.png")] });
    expect(dispatched!.payload.message).toEqual(message.message);
    // Its bytes are gone from VM Bridge, and a message sent again does not store them again.
    expect((await fetch(url)).status).toBe(404);
    await call("orchestration.dispatchCommand", { ...message, commandId: "cmd2" });
    expect(vm2.requests.map((entry) => entry.tag)).toEqual(["assets.persistChatAttachments", "orchestration.dispatchCommand", "orchestration.dispatchCommand"]);
    close();
  });

  test("they are checked as T3 checks them, and go only with a message in their own thread", async () => {
    const vm1 = fakeVm();
    const backends: Record<string, Backend | undefined> = {};
    const { call, close } = setup(backends);
    const persist = (attachments: Wire[]) => call("assets.persistChatAttachments", { threadId: "Thread One", messageId: "message-1", attachments });
    expect(error(await persist([{ ...image("a.png"), mimeType: "image/jpeg" }]))).toEqual({ _tag: "PersistChatAttachmentsError", message: "Attachment a.png has an invalid image payload." });
    expect(error(await persist([image("a.png", pngDataUrl, 12)]))).toEqual({ _tag: "PersistChatAttachmentsError", message: "Attachment a.png size does not match its payload." });
    expect(error(await persist([image("a.png", "data:image/png;base64,iVBO=w0K")]))).toMatchObject({ message: "Attachment a.png has an invalid image payload." });

    const attachments = value(await persist([image("a.png")])).attachments as Wire[];
    backends.vm1 = vm1.backend;
    // Named in a message for a thread on another VM, the image stays where it is and the VM finds no such attachment.
    const message = { type: "message.dispatch", commandId: "cmd1", threadId: "thread-a", message: { text: "look", attachments } };
    await call("orchestration.dispatchCommand", message);
    expect(vm1.requests.map((entry) => entry.tag)).toEqual(["orchestration.dispatchCommand"]);
    expect(vm1.requests[0]!.payload.message).toEqual(message.message);
    close();
  });
});

const gatewaySettings = (...names: string[]) => ({
  mcpGatewayEnabled: true,
  mcpServers: Object.fromEntries(names.map((name) => [name, { enabled: true, transport: { type: "http", url: `https://${name}.example`, headers: [] } }])),
});

describe("T3 MCP gateway", () => {
  test("settings, status, icons and sign-out agree on the owner, including a sleeping namesake", async () => {
    const docs = { name: "docs", summary: "https://docs.example", signIn: "signed-in" };
    const shared = { ...docs, name: "shared", summary: "https://shared.example" };
    const vm1 = fakeVm((tag) => {
      if (tag === "mcpGateway.servers") return { enabled: true, servers: [shared, docs] };
      if (tag === "mcpGateway.serverIcons") return { icons: { shared: "shared-icon", docs: "icon" } };
      if (tag === "tools.list") return { mcpServers: [docs], skills: [] };
      return null;
    });
    const vm2 = fakeVm((tag) => tag === "mcpGateway.servers" ? { enabled: true, servers: [] } : { icons: {} });
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend, vm2: vm2.backend };
    const { call, woken, close, store } = setup(backends, {
      vm1: gatewaySettings("docs", "shared"), vm2: gatewaySettings(), vm3: gatewaySettings("shared", "offline"),
    });
    store.updateVm("vm3", { state: "sleeping" });
    const config = gatewaySettings("shared").mcpServers.shared;
    expect(value(await call("server.getSettings", {})).mcpServers).toEqual({
      ...gatewaySettings("docs", "offline").mcpServers, "shared--vm1": config, "shared--vm3": config,
    });
    const discovery = { enabled: true, servers: [
      docs, { name: "offline", summary: "https://offline.example", signIn: "unreachable" },
      { ...shared, name: "shared--vm1" }, { ...shared, name: "shared--vm3", signIn: "unreachable" },
    ] };
    const icons = { icons: { docs: "icon", "shared--vm1": "shared-icon" } };
    expect(value(await call("mcpGateway.servers", {}))).toEqual(discovery);
    expect(value(await call("mcpGateway.serverIcons", {}))).toEqual(icons);
    expect(value(await call("tools.list", {})).mcpServers).toEqual([docs]);
    for (const server of ["shared", "unknown"]) {
      expect(error(await call("mcpGateway.signOut", { server }))._tag).toBe("ProviderMcpSignInError");
    }
    backends.vm1 = backends.vm2 = undefined;
    expect(value(await call("mcpGateway.servers", {}))).toEqual(discovery);
    expect(value(await call("mcpGateway.serverIcons", {}))).toEqual(icons);
    expect(woken).toEqual([]);
    const signOut = call("mcpGateway.signOut", { server: "shared--vm1", removingFrom: null });
    backends.vm1 = vm1.backend;
    expect(value(await signOut)).toBeNull();
    expect(vm1.requests.at(-1)).toEqual({ tag: "mcpGateway.signOut", payload: { server: "shared", removingFrom: null } });
    expect(vm2.requests.map((req) => req.tag)).toEqual(["mcpGateway.servers", "mcpGateway.serverIcons"]);
    expect(woken).toEqual(["vm1"]);
    close();
  });

  test("qualified names fit T3's limit and cannot shadow an existing server", async () => {
    const long = "x".repeat(48);
    const { call, close } = setup({}, {
      vm1: gatewaySettings("docs", long), vm2: gatewaySettings("docs", long), vm3: gatewaySettings("docs--vm1"),
    });
    const configs = value(await call("server.getSettings", {})).mcpServers as Record<string, Wire>;
    const names = Object.keys(configs);
    expect(names).toHaveLength(5);
    expect(names.every((name) => /^[a-z][a-z0-9_-]{0,47}$/.test(name))).toBeTrue();
    expect(configs["docs--vm1"]).toEqual(gatewaySettings("docs--vm1").mcpServers["docs--vm1"]);
    const servers = value(await call("mcpGateway.servers", {})).servers as { name: string }[];
    expect(servers.map(({ name }) => name).sort()).toEqual(names.sort());
    close();
  });

  test("two sign-ins with the same native name never exchange callbacks or wake to finish", async () => {
    const login = (state: string) => fakeVm((tag) => tag.endsWith(".start")
      ? { authorizationUrl: "https://auth.example/login?state=" + state }
      : { signedInAt: "2026-12-13T00:00:00.000Z" });
    const vm1 = login("first");
    const vm2 = login("second");
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { call, woken, close, store, leases } = setup(backends, { vm1: gatewaySettings("docs"), vm2: gatewaySettings("docs") });
    store.updateVm("vm2", { state: "sleeping" });
    const start = (server: string) => call("mcpGateway.signIn.start", { server });
    const complete = (server: string, state: string) => call("mcpGateway.signIn.complete", { server, callbackUrl: "http://localhost/cb?state=" + state });
    expect(error(await start("docs"))._tag).toBe("ProviderMcpSignInError");
    await start("docs--vm1");
    const waking = start("docs--vm2");
    backends.vm2 = vm2.backend;
    expect(value(await waking).authorizationUrl).toContain("second");
    expect(error(await complete("docs--vm2", "first"))._tag).toBe("ProviderMcpSignInError");
    expect(value(await complete("docs--vm2", "second")).signedInAt).toBeDefined();
    expect(vm2.requests).toEqual([
      { tag: "mcpGateway.signIn.start", payload: { server: "docs" } },
      { tag: "mcpGateway.signIn.complete", payload: { server: "docs", callbackUrl: "http://localhost/cb?state=second" } },
    ]);
    backends.vm1 = undefined;
    expect(error(await complete("docs--vm1", "first"))._tag).toBe("ProviderMcpSignInError");
    expect(vm1.requests).toHaveLength(1);
    expect(leases()).toBe(0);
    expect(woken).toEqual(["vm2"]);
    close();
  });

  test("a cancelled sign-in and a changed owner never receive the pending request after wake", async () => {
    const vm1 = fakeVm();
    const backends: Record<string, Backend | undefined> = {};
    const { call, request, sent, holdWake, leases, interrupt, hub, close, woken } = setup(backends, { vm1: gatewaySettings("docs"), vm2: gatewaySettings() });
    const resume = holdWake();
    const cancelled = request("provider.mcpSignIn.start", { server: "docs", threadId: "thread-a", providerThreadId: "p" });
    expect(leases()).toBe(1);
    await interrupt(cancelled.requestId);
    expect(leases()).toBe(0);
    const pending = call("mcpGateway.signIn.start", { server: "docs" });
    hub.nativeConfig("vm2")!.settings = gatewaySettings("docs");
    backends.vm1 = vm1.backend;
    resume();
    await cancelled.handled;
    expect(error(await pending)._tag).toBe("ProviderMcpSignInError");
    expect(sent.some((frame) => frame.requestId === cancelled.requestId)).toBeFalse();
    expect(vm1.requests).toEqual([]);
    expect(leases()).toBe(0);
    expect(woken).toEqual(["vm1", "vm1"]);
    close();
  });

  test("a duplicate rename translates its secret references only for the selected VM", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm(() => gatewaySettings("new"));
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { call, woken, close } = setup(backends, { vm1: gatewaySettings("docs"), vm2: gatewaySettings("docs") });
    const patch = (server: string) => ({ mcpServers: { "docs--vm2": null, new: { enabled: true, transport: {
      type: "http", url: "https://docs.example", headers: [{ name: "key", value: "", sensitive: true, valueRedacted: true, storedAs: { server, variable: "old" } }],
      oauth: { clientId: "test", clientSecret: { value: "", sensitive: true, valueRedacted: true, storedAs: { server } } },
    } } } });
    expect(error(await call("server.updateSettings", { patch: patch("docs--vm1") }))._tag).toBe("ServerSettingsError");
    expect(error(await call("server.updateSettings", { patch: { mcpServers: { docs: null } } }))._tag).toBe("ServerSettingsError");
    expect(woken).toEqual([]);
    const result = call("server.updateSettings", { patch: patch("docs--vm2") });
    backends.vm2 = vm2.backend;
    expect(value(await result).mcpServers).toEqual(gatewaySettings("docs", "new").mcpServers);
    expect(vm2.requests).toEqual([{ tag: "server.updateSettings", payload: { patch: { mcpServers: { docs: null, new: patch("docs").mcpServers.new } } } }]);
    expect(woken).toEqual(["vm2"]);
    expect(vm1.requests).toEqual([]);
    close();
  });

  test("only the starting device and connection can finish, and callbacks never enter traffic or settings", async () => {
    const authorizationUrl = "https://auth.example/login?state=secret";
    const callback = { server: "docs", callbackUrl: "http://127.0.0.1/callback?code=secret&state=secret" };
    const vm1 = fakeVm((tag) => tag.endsWith(".start") ? { authorizationUrl } : { signedInAt: "2026-12-13T00:00:00.000Z" });
    const replacement = fakeVm();
    const backends = { vm1: vm1.backend };
    const { call, client, close, leases, recorded } = setup(backends, { vm1: gatewaySettings("docs") });
    const start = () => call("mcpGateway.signIn.start", { server: "docs" });
    const complete = () => call("mcpGateway.signIn.complete", callback);
    expect(value(await start())).toEqual({ authorizationUrl });
    client.clientId = "other";
    expect(error(await complete())._tag).toBe("ProviderMcpSignInError");
    client.clientId = "c1";
    expect(error(await call("mcpGateway.signIn.complete", { ...callback, callbackUrl: "http://127.0.0.1/callback?state=wrong" }))._tag).toBe("ProviderMcpSignInError");
    expect(value(await complete()).signedInAt).toBe("2026-12-13T00:00:00.000Z");
    expect(error(await complete())._tag).toBe("ProviderMcpSignInError");
    await start();
    backends.vm1 = replacement.backend;
    expect(error(await complete())._tag).toBe("ProviderMcpSignInError");
    expect(replacement.requests).toEqual([]);
    expect(vm1.requests.filter((req) => req.tag.endsWith(".complete"))).toEqual([{ tag: "mcpGateway.signIn.complete", payload: callback }]);
    expect(JSON.stringify(value(await call("server.getSettings", {})))).not.toContain("example/login");
    expect(JSON.stringify(recorded)).not.toContain("secret");
    expect(leases()).toBe(0);
    close();
  });

  test("an agent sign-in follows its thread, even when an environment server has the same name", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm((tag) => tag.endsWith(".start") ? { authorizationUrl: "https://auth.example/login", signedInAt: null } : { signedInAt: "2026-12-13T00:00:00.000Z" });
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { call, close, woken } = setup(backends, { vm1: gatewaySettings("docs"), vm2: gatewaySettings("docs") });
    const input = { threadId: "Thread One", providerThreadId: "p", server: "docs" };
    const pending = call("provider.mcpSignIn.start", input);
    backends.vm2 = vm2.backend;
    await pending;
    expect(woken).toEqual(["vm2"]);
    const callback = { ...input, callbackUrl: "http://127.0.0.1/callback?code=example" };
    expect(error(await call("provider.mcpSignIn.complete", { ...callback, providerThreadId: "another" }))._tag).toBe("ProviderMcpSignInError");
    expect(value(await call("provider.mcpSignIn.complete", callback)).signedInAt).toBe("2026-12-13T00:00:00.000Z");
    expect(vm1.requests).toEqual([]);
    expect(vm2.requests.map((req) => req.tag)).toEqual(["provider.mcpSignIn.start", "provider.mcpSignIn.complete"]);
    close();
  });

  test("interrupting status checks and sign-in cancels each request and ignores late replies", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    vm1.backend.call = Backend.prototype.call;
    vm2.backend.call = Backend.prototype.call;
    const { request, interrupt, leases, sent, close } = setup({ vm1: vm1.backend, vm2: vm2.backend }, { vm1: gatewaySettings("docs") });
    for (const tag of ["mcpGateway.servers", "mcpGateway.signIn.start"]) {
      const { requestId, handled } = request(tag, { server: "docs" });
      await interrupt(requestId);
      await handled;
    }
    expect(vm1.interrupted).toEqual(["mcpGateway.servers", "mcpGateway.signIn.start"]);
    expect(vm2.interrupted).toEqual(["mcpGateway.servers"]);
    expect(leases()).toBe(0);
    expect(sent).toEqual([]);
    close();
  });

  test("agent switches compose while the VM sleeps and cannot smuggle values into fleet settings", async () => {
    const { call, close, store } = setup({}, { vm1: { ...gatewaySettings(), disabledAgentMcpServers: ["old"] } });
    const change = async (name: string, off: boolean) => value(await call("server.updateSettings", { patch: { setAgentMcpServerOff: { name, off } } }));
    expect((await change("docs", true)).disabledAgentMcpServers).toEqual(["old", "docs"]);
    expect((await change("old", false)).disabledAgentMcpServers).toEqual(["docs"]);
    expect(error(await call("server.updateSettings", { patch: { disabledAgentMcpServers: [{ value: "bad" }] } }))._tag).toBe("ServerSettingsError");
    expect(new Settings(store.db).get("t3Settings")).toEqual({ disabledAgentMcpServers: ["docs"] });
    close();
  });

  test("a settings patch reaches just its owner, with secrets redacted by T3 and no fleet replay", async () => {
    const before = gatewaySettings("old");
    const vm1 = fakeVm();
    const vm2 = fakeVm(() => gatewaySettings("docs"));
    const { call, store, recorded, close } = setup({ vm1: vm1.backend, vm2: vm2.backend }, { vm1: gatewaySettings("other"), vm2: before });
    const transport = { type: "http", url: "https://docs.example", headers: [{ name: "key", value: "sensitive-value", sensitive: true }] };
    const patch = { mcpServers: { old: null, docs: { enabled: true, transport } } };
    expect(value(await call("server.updateSettings", { patch })).mcpServers).toEqual(gatewaySettings("other", "docs").mcpServers);
    expect(error(await call("server.updateSettings", { patch: { mcpServers: { docs: null, other: null } } }))._tag).toBe("ServerSettingsError");
    expect(vm1.requests).toEqual([]);
    expect(vm2.requests).toEqual([{ tag: "server.updateSettings", payload: { patch } }]);
    expect(JSON.stringify([store.snapshot("vm2", "config"), recorded, new Settings(store.db).get("t3Settings")])).not.toContain("sensitive-value");
    close();
  });

  test("aborting a streaming MCP request closes the upstream connection", async () => {
    const closed = Promise.withResolvers<void>();
    const vm = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      request.signal.addEventListener("abort", () => closed.resolve());
      const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("data: first\n\n")); } });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    } });
    const backend = new Backend("vm1", { url: vm.url.origin }, "private", async () => { throw new Error(); });
    const { fetch, close } = setup({ vm1: backend }, { vm1: gatewaySettings("docs") });
    try {
      const controller = new AbortController();
      const result = await fetch("/mcp/up/docs", { headers: { authorization: "Bearer " + "x".repeat(43) }, signal: controller.signal });
      const first = await result.body!.getReader().read();
      expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");
      controller.abort();
      await closed.promise;
    } finally {
      vm.stop(true);
      close();
    }
  });

  test("the relay keeps only protocol headers and the session bearer, refuses browser and bridge credentials and never wakes a VM", async () => {
    const received: Wire[] = [];
    const vm = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      received.push({ url: request.url, headers: Object.fromEntries(request.headers), body: await request.text() });
      return new Response("data: hello\n\n", { headers: { "content-type": "text/event-stream", "mcp-session-id": "session", "set-cookie": "private", "x-private": "secret" } });
    } });
    const backend = new Backend("vm1", { url: vm.url.origin + "/?preview=private", headers: { "x-preview": "private" } }, "vm-admin", async () => { throw new Error(); });
    const { clients, fetch, close, woken, store, hub } = setup({ vm1: backend }, { vm1: gatewaySettings("docs", "shared"), vm2: gatewaySettings("shared") });
    try {
      const path = "/mcp/up/docs";
      const authorization = "Bearer " + "x".repeat(43);
      const bridge = clients.exchange(clients.createLink("device").token);
      expect(isT3Path(path)).toBe(true);
      store.updateVm("vm2", { t3Token: "t".repeat(43) });
      hub.settings.set("peerRoutes", [{ source: "vm1", target: "vm2", environmentId: "two", port: 1234, bearerHash: hashToken("Bearer " + "p".repeat(43)) }]);
      for (const token of ["t".repeat(43), "p".repeat(43)]) {
        expect((await fetch(path, { headers: { authorization: "Bearer " + token } })).status).toBe(401);
      }
      expect((await fetch(path, { headers: { authorization: "Bearer " + bridge } })).status).toBe(401);
      expect((await fetch(path, { headers: { origin: "https://example.com", authorization } })).status).toBe(403);
      expect((await fetch(path, { method: "OPTIONS" })).status).toBe(405);
      expect((await fetch(path + "/extra", { headers: { authorization } })).status).toBe(404);
      expect((await fetch("/mcp/up/shared", { headers: { authorization } })).status).toBe(401);
      expect(received).toEqual([]);
      const body = '{"threadId":"Thread One","cwd":"/projects/test"}';
      const result = await fetch(path + "?preview=attacker&token=secret", { method: "POST", body, headers: {
        authorization, "mcp-protocol-version": "2025-11-25", cookie: "private", "x-preview": "attacker", "x-extra": "private",
      } });
      expect(await result.text()).toBe("data: hello\n\n");
      expect(result.headers.get("mcp-session-id")).toBe("session");
      expect(result.headers.has("access-control-allow-origin")).toBe(false);
      expect(result.headers.has("set-cookie")).toBe(false);
      expect(result.headers.has("x-private")).toBe(false);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ url: vm.url.origin + path + "?preview=private", body, headers: { authorization, "mcp-protocol-version": "2025-11-25", "x-preview": "private" } });
      expect(received[0]!.headers).not.toHaveProperty("x-extra");
      expect(received[0]!.headers).not.toHaveProperty("cookie");
      expect(woken).toEqual([]);
    } finally {
      vm.stop(true);
      close();
    }
  });
});
