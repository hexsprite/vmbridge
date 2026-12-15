import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { Clients } from "../src/auth/clients.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { T3Gateway } from "../src/gateway/http.ts";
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

function setup(backends: Record<string, Backend | undefined>) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const id of ["vm1", "vm2", "vm3"]) store.insertVm({ id, provider: "kubi", name: id, size: "medium", state: "ready", createdAt: 0 });
  store.setThreadVm("thread-a", "vm1");
  store.setThreadVm("Thread One", "vm2");
  const woken: string[] = [];
  let leases = 0;
  let wake: Promise<void> = Promise.resolve();
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends[id],
    connected: () => Object.keys(backends).filter((id) => backends[id]),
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
  const gateway = new T3Gateway(hub, rpc, new Clients(store.db));
  const sent: Wire[] = [];
  const client: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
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
  const fetch = (path: string) => gateway.fetch(new Request(`http://bridge${path}`), () => null, () => null) as Promise<Response>;
  const close = () => {
    gateway.close();
    hub.close();
  };
  return {
    store,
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

  test("tools.list asks the thread's VM and wakes none", async () => {
    const list = { mcpServers: [{ name: "docs", summary: "npx docs", definedBy: "settings", settingsEnabled: true, enabled: true }], skills: [] };
    const vm1 = fakeVm(() => list);
    const { call, close, woken } = setup({ vm1: vm1.backend });
    expect(value(await call("tools.list", { threadId: "thread-a" }))).toEqual(list);
    expect(vm1.requests).toEqual([{ tag: "tools.list", payload: { threadId: "thread-a" } }]);
    expect(error(await call("tools.list", { threadId: "Thread One" }))).toEqual({ _tag: "AgentToolsListError", message: "This VM is asleep. Sending a message wakes it." });
    expect(error(await call("tools.list", { threadId: "nowhere" }))).toEqual({ _tag: "AgentToolsListError", message: "Couldn't read thread nowhere." });
    expect(woken).toEqual([]);
    close();
  });

  test("MCP servers agents load are merged across awake VMs, and the MCP gateway is not offered", async () => {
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
    const { call, close, woken } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { servers } = value(await call("tools.agentMcpServers", {})) as { servers: { name: string; sources: Wire[] }[] };
    expect(servers.map((entry) => entry.name)).toEqual(["docs", "other"]);
    expect(servers[0]!.sources).toEqual([
      { agent: "Claude", driver: "claudeAgent", file: "~/.claude.json" },
      { agent: "Codex", driver: "codex", file: ".codex/config.toml", project: "/vms/vm1/workspace/one" },
      { agent: "Codex", driver: "codex", file: ".codex/config.toml", project: "/vms/vm2/workspace/two" },
    ]);
    expect(woken).toEqual([]);

    expect(value(await call("mcpGateway.servers", {}))).toEqual({ enabled: false, servers: [] });
    expect(value(await call("mcpGateway.serverIcons", {}))).toEqual({ icons: {} });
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
