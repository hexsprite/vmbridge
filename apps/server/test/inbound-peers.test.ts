import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { Clients } from "../src/auth/clients.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { isT3Path, T3Gateway } from "../src/gateway/http.ts";
import { Hub } from "../src/gateway/hub.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const redirect = "http://127.0.0.1/t3code-peer-link";
const resource = "https://bridge.test/mcp";
const verifier = "v".repeat(43);
const access = "approval-required";
const mode = "approval-required/plan";
const sender = "mac/parent/Task";
const pin = { projectId: "shared", vmId: "two", senderEnvironmentId: "mac", senderThreadId: "parent" };

function setup() {
  const db = openDatabase(":memory:");
  const store = new Store(db, testEncryption);
  const settings = new Settings(db);
  const backends = new Map<string, Backend>();
  const calls: { vm: string; path: string; auth: string | null; body: string; limit: string | null; sender: string | null }[] = [];
  const identities = new Map<string, string>();
  const awake = new Set(["one", "two"]);
  const wakes: string[] = [];
  const pauseToken = new Map<string, () => Promise<void>>();
  function sleep(vm: string) {
    awake.delete(vm);
    store.updateVm(vm, { state: "sleeping" });
  }
  store.insertProject({ id: "shared", url: "https://example.com/repo", title: "Repo", branch: null, createdAt: 1 });
  for (const vm of awake) {
    const environment = {
      environmentId: "env-" + vm,
      capabilities: { mcpModeLimitHeader: true, linkFence: true, linkThreadStream: true, peerLinkPairingCodes: true },
    };
    identities.set(vm, environment.environmentId);
    store.insertVm({ id: vm, name: vm, provider: "aws", size: "instance", state: "ready", createdAt: backends.size });
    store.updateVm(vm, { sandboxId: vm });
    store.saveSnapshot(vm, "config", { environment });
    store.addProjectVm("shared", vm);
    store.setCheckout("shared", vm, "/workspace/repo");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const auth = request.headers.get("authorization");
        const body = await request.text();
        calls.push({ vm, path, auth, body, limit: request.headers.get("t3-mode-limit"), sender: request.headers.get("t3-sender-thread") });
        if (path === "/.well-known/t3/environment") return Response.json({ ...environment, environmentId: identities.get(vm) });
        if (path === "/api/auth/pairing-token" && auth === "Bearer admin-" + vm) {
          return Response.json({ purpose: "peer-link", credential: "code-" + vm, access, expiresAt: new Date(Date.now() + 120_000).toISOString() });
        }
        if (path === "/oauth/mcp/register") return Response.json({ client_id: vm }, { status: 201 });
        if (path === "/oauth/mcp/decision") {
          const { authorization, decision } = JSON.parse(body);
          if (decision.code !== "code-" + vm || decision.access !== access || authorization.resource !== new URL(request.url).origin + "/mcp")
            return new Response(null, { status: 400 });
          return Response.json({ redirectTo: redirect + "?code=approved&state=" + authorization.state });
        }
        if (path === "/oauth/mcp/token") {
          await pauseToken.get(vm)?.();
          return Response.json({ access_token: "peer-" + vm, token_type: "Bearer", expires_in: 600 });
        }
        if (path === "/oauth/mcp/revoke") return new Response(null);
        if (path.startsWith("/api/attachments/upload/") && !auth) return new Response(null, { status: 204 });
        if (auth !== "Bearer peer-" + vm) return new Response(null, { status: 401 });
        if (path.endsWith("/stream") && new URL(request.url).searchParams.has("live")) {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (path.startsWith("/api/links/thread/")) return Response.json({ vm });
        const { method, params } = JSON.parse(body);
        if (method === "initialize") return Response.json({}, { headers: { "mcp-session-id": "session-" + vm } });
        if (request.headers.get("mcp-session-id") !== "session-" + vm) return new Response(null, { status: 404 });
        if (method === "notifications/initialized") return new Response(null, { status: 202 });
        const args = params.arguments;
        let value: Wire = { vm };
        if (params.name === "t3_project_list") value = { projects: [{ id: "shared" }, { id: vm }], nextCursor: null };
        if (params.name === "t3_thread_list") value = { threads: [{ threadId: "thread-" + vm }], total: 1, nextCursor: null };
        if (params.name === "t3_attachment_prepare_upload") {
          value = { attachmentId: "native-" + vm, relativeUrl: "/api/attachments/upload/claims." + "a".repeat(43) };
        }
        if (params.name === "t3_thread_import") value = { vm, attachment: args.bundle.attachmentId, threadId: "imported" };
        if (params.name === "t3_thread_launch") {
          const threadId = "thread-" + args.clientRequestId;
          value = { vm, threadId, runId: "run-" + args.clientRequestId, link: "t3-thread://v2/env-" + vm + "/" + threadId };
        }
        const data = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: value, content: [] } });
        return new Response("data: " + data + "\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    });
    cleanups.push(() => {
      void server.stop(true);
    });
    backends.set(
      vm,
      new Backend(vm, { url: server.url.href }, "admin-" + vm, async () => {
        throw new Error();
      }),
    );
  }
  const fleet = Object.assign(new EventEmitter(), {
    connected: () => [...awake],
    backend: (id: string) => (awake.has(id) ? backends.get(id) : undefined),
    ensure: async (id: string) => {
      if (!awake.has(id)) {
        wakes.push(id);
        if (store.vmState(id) !== "sleeping") throw new Error("offline");
        awake.add(id);
        store.updateVm(id, { state: "ready" });
      }
      return backends.get(id);
    },
    lease: () => () => {},
    leased: (vm: string) => vm === "one",
    prepareLinkedProject: async () => {},
  }) as unknown as Fleet;
  const traffic = { record() {}, refused() {} } as unknown as Traffic;
  const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null });
  const clients = new Clients(db);
  const manager = clients.exchange(clients.createLink("manager").token)!;
  const device = clients.exchange(clients.createLink("other", false).token)!;
  const open = () => new T3Gateway(hub, {} as never, clients);
  let gateway = open();
  cleanups.push(() => {
    gateway.close();
    hub.close();
    db.close();
  });
  const send = async (path: string, body?: Wire | URLSearchParams, token?: string, extra?: Record<string, string>) => {
    const headers = new Headers(extra);
    if (token) headers.set("authorization", "Bearer " + token);
    const req = new Request("http://bridge.test" + path, {
      method: body ? "POST" : "GET",
      headers,
      body: body instanceof URLSearchParams ? body : body && JSON.stringify(body),
    });
    return (await gateway.fetch(
      req,
      () => null,
      () => null,
      { secure: true },
    ))!;
  };
  const issue = (token = manager) => send("/api/auth/pairing-token", { purpose: "peer-link", access }, token);
  async function register() {
    const response = await issue();
    expect(response.status).toBe(200);
    const { credential, id } = (await response.json()) as { credential: string; id: string };
    const client = await send("/oauth/mcp/register", { client_name: "Mac", software_id: "t3code-peer-link", redirect_uris: [redirect] });
    const { client_id } = (await client.json()) as { client_id: string };
    const authorization = {
      client_id,
      response_type: "code",
      resource,
      state: "state",
      redirect_uri: redirect,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    };
    const decide = (level = access) => send("/oauth/mcp/decision", { authorization, decision: { _tag: "pairing-code", code: credential, access: level } });
    const exchange = async (decision: Response, proof = verifier) => {
      const { redirectTo } = (await decision.clone().json()) as { redirectTo: string };
      const code = new URL(redirectTo).searchParams.get("code")!;
      return send(
        "/oauth/mcp/token",
        new URLSearchParams({
          grant_type: "authorization_code",
          client_id,
          resource,
          redirect_uri: redirect,
          code,
          code_verifier: proof,
        }),
      );
    };
    return { decide, exchange, id, credential };
  }
  async function link() {
    const { decide, exchange, id } = await register();
    const response = await exchange(await decide());
    expect(response.status).toBe(200);
    const { access_token: token } = (await response.json()) as { access_token: string };
    const init = await send("/mcp", { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } }, token, {
      "t3-mode-limit": mode,
    });
    const call = (name: string, args: Wire, extra: Record<string, string> = {}) =>
      send(
        "/mcp",
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name, arguments: args },
        },
        token,
        {
          "mcp-session-id": init.headers.get("mcp-session-id")!,
          "mcp-protocol-version": "2025-06-18",
          "t3-mode-limit": mode,
          "t3-sender-thread": sender,
          ...extra,
        },
      );
    return { token, call, id };
  }
  return {
    send,
    upload: (path: string) => gateway.fetch(new Request("http://bridge.test" + path, {
      method: "POST", body: "bundle", headers: { "content-type": "application/x-git-bundle" },
    }), () => null, () => null),
    register,
    issue,
    link,
    manager,
    device,
    calls,
    clients,
    settings,
    identities,
    awake,
    sleep,
    wakes,
    pauseToken,
    store,
    restart() {
      gateway.close();
      gateway = open();
    },
  };
}

async function value(response: Response) {
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: { structuredContent: Wire } }).result.structuredContent;
}

test("only a current manager's peer grant works once, for the selected access and PKCE verifier", async () => {
  const t = setup();
  expect(isT3Path("/mcp")).toBe(true);
  expect(isT3Path("/oauth/mcp/decision")).toBe(true);
  expect((await t.issue(t.device)).status).toBe(403);
  expect((await t.send("/api/vmbridge/peer-links", undefined, t.device)).status).toBe(403);
  expect((await t.send("/mcp", {}, t.manager)).status).toBe(401);
  expect(t.calls).toHaveLength(0);
  const pending = await t.register();
  expect(JSON.stringify(t.settings.get("inboundPeers"))).not.toContain(pending.credential);
  expect((await pending.decide("full-access")).status).toBe(400);
  const decision = await pending.decide();
  expect((await pending.decide()).status).toBe(400);
  expect((await pending.exchange(decision, "x".repeat(43))).status).toBe(400);
  expect((await pending.exchange(decision)).status).toBe(400);
  const later = await t.register();
  t.clients.setManageLinks(t.clients.authenticate(t.manager)!.id, false);
  expect((await later.decide()).status).toBe(400);
  expect(t.calls.some((call) => call.path === "/oauth/mcp/token")).toBe(false);
});

test("a sender's next launch, retry, run and linked reads stay on its prepared VM across restart", async () => {
  const t = setup();
  const { token, call, id } = await t.link();
  const list = await value(await call("t3_project_list", {}));
  expect(list.projects).toEqual([{ id: "shared" }, { id: "one" }, { id: "two" }]);
  expect((await t.send("/api/vmbridge/peer-links/pin", { ...pin, id }, t.device)).status).toBe(403);
  expect((await t.send("/api/vmbridge/peer-links/pin", { ...pin, id }, t.manager)).status).toBe(200);
  const launch = (key: string, from = sender) => call("t3_thread_launch", { projectId: "shared", clientRequestId: key }, { "t3-sender-thread": from });
  expect((await value(await launch("else", "mac/another/Task"))).vm).toBe("one");
  expect(await value(await launch("pinned"))).toMatchObject({ vm: "two", link: "t3-thread://v2/" + t.settings.get("bridgeId") + "/thread-pinned" });
  t.restart();
  expect((await value(await launch("pinned"))).vm).toBe("two");
  expect((await value(await launch("next"))).vm).toBe("one");
  expect((await value(await call("t3_thread_wait", { threadId: "thread-pinned", runId: "run-pinned" }))).vm).toBe("two");
  expect((await call("t3_thread_wait", { threadId: "thread-next", runId: "run-pinned" })).status).toBe(404);
  for (const read of ["item", "history", "stream"]) {
    const reply = await t.send("/api/links/thread/" + read + "?thread=thread-pinned", undefined, token);
    expect(await reply.json()).toEqual({ vm: "two" });
  }
  expect((await t.send("/api/projects", undefined, token)).status).toBe(401);
  expect((await call("t3_project_list", {}, { origin: "https://browser" })).status).toBe(403);
  expect((await call("t3_project_list", {}, { "t3-mode-limit": "" })).status).toBe(400);
  expect(t.calls.filter((row) => row.path === "/mcp").every((row) => row.auth === "Bearer peer-" + row.vm && row.limit === mode)).toBe(true);
  expect(t.calls.find((row) => row.body.includes("run-pinned"))?.sender).toBe(sender);
  expect(t.calls.filter((row) => row.auth?.startsWith("Bearer admin-")).map((row) => row.path)).toEqual(["/api/auth/pairing-token", "/api/auth/pairing-token"]);
  expect(JSON.stringify(t.calls)).not.toContain(token);
  const stored = JSON.stringify(t.settings.get("inboundPeers"));
  for (const secret of [token, "peer-one", "code-two"]) expect(stored).not.toContain(secret);
  const stream = await t.send("/api/links/thread/stream?thread=thread-pinned&live=1", undefined, token);
  const reader = stream.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  const closed = reader.read().then(
    (part) => part.done,
    () => true,
  );
  await t.send("/oauth/mcp/revoke", new URLSearchParams({ token }));
  expect(await closed).toBe(true);
  expect((await call("t3_project_list", {})).status).toBe(401);
  expect(
    t.calls
      .filter((row) => row.path === "/oauth/mcp/revoke")
      .map((row) => row.body)
      .sort(),
  ).toEqual(["token=peer-one", "token=peer-two"]);
});

test("a manager can add a prepared VM to an existing grant, and a replacement never gets the old credential", async () => {
  const t = setup();
  t.awake.delete("two");
  const { call, id } = await t.link();
  expect(t.calls.some((row) => row.vm === "two")).toBe(false);
  t.awake.add("two");
  expect((await t.send("/api/vmbridge/peer-links/pin", { ...pin, id }, t.manager)).status).toBe(200);
  const launch = () => call("t3_thread_launch", { projectId: "shared", clientRequestId: "retry" });
  t.identities.set("two", "replacement");
  t.calls.length = 0;
  expect((await launch()).status).toBe(502);
  expect(t.calls.map((row) => row.auth)).toEqual([null]);
  t.identities.set("two", "env-two");
  expect((await value(await launch())).vm).toBe("two");
  await t.send("/api/auth/pairing-links/revoke", { id }, t.manager);
  expect((await launch()).status).toBe(401);
});

test("prepare an external run before pairing, then use the unified destination and consume the choice once", async () => {
  const t = setup();
  const reserve = { provider: "aws", projectId: "shared", senderEnvironmentId: "mac", threadId: "parent", runId: "first" };
  const path = "/api/vmbridge/links/prepare";
  expect((await t.send(path, reserve, t.device)).status).toBe(403);
  const prepared = await t.send(path, reserve, t.manager);
  expect(await prepared.json()).toMatchObject({ vmId: "two", environmentId: t.settings.get("bridgeId") });
  expect(t.settings.get("inboundPeers")).toEqual([]);
  const { call } = await t.link();
  const launch = (clientRequestId: string, from = sender) =>
    call("t3_thread_launch", { projectId: "shared", clientRequestId }, { "t3-sender-thread": from });
  expect((await value(await launch("other", "mac/another/title"))).vm).toBe("one");
  expect((await value(await launch("prepared"))).vm).toBe("two");
  expect((await value(await launch("prepared"))).vm).toBe("two");
  expect((await value(await launch("after"))).vm).toBe("one");
  expect(t.settings.get("incomingRuns")).toEqual([]);
  expect((await t.send(path, { ...reserve, runId: "second" }, t.manager)).status).toBe(200);
  expect((await value(await launch("again"))).vm).toBe("two");
});

test("an inbound Git handoff waits for the destination project and keeps each upload private to its grant", async () => {
  const t = setup();
  const first = await t.link();
  const other = await t.link();
  const slot = await value(await first.call("t3_attachment_prepare_upload", {
    upload: { type: "file", name: "change.bundle", sizeBytes: 6, mimeType: "application/x-git-bundle" },
  }));
  expect((await t.upload(String(slot.relativeUrl)))?.status).toBe(204);
  const input = { source: { handoffId: "move-1" }, projectId: "shared", bundle: { attachmentId: slot.attachmentId } };
  expect((await other.call("t3_thread_import", input)).status).toBe(404);
  expect((await t.send("/api/vmbridge/peer-links/pin", { ...pin, id: first.id }, t.manager)).status).toBe(200);
  expect(await value(await first.call("t3_thread_import", input))).toMatchObject({ vm: "two", attachment: "native-two" });
  t.restart();
  expect(await value(await first.call("t3_thread_import", input))).toMatchObject({ vm: "two", attachment: "native-two" });
  expect(t.calls.filter((row) => row.path.startsWith("/api/attachments/upload/"))).toMatchObject([{ vm: "two", auth: null, body: "bundle" }]);
});

test("pairing snapshots sleeping identities, then concurrent native calls share one credential per VM", async () => {
  const t = setup();
  t.sleep("one");
  t.sleep("two");
  const { id, call, token } = await t.link();
  expect((await value(await call("t3_project_list", {}))).projects).toEqual([]);
  expect(t.calls).toHaveLength(0);
  expect(t.wakes).toEqual([]);
  t.restart();
  t.store.claimThread("existing", "two");
  const read = () => t.send("/api/links/thread/item?thread=existing", undefined, token);
  const [item, tool] = await Promise.all([read(), call("t3_thread_read", { threadId: "existing" })]);
  expect(await item.json()).toEqual({ vm: "two" });
  expect((await value(tool)).vm).toBe("two");
  expect(t.wakes).toEqual(["two"]);
  expect(t.calls.filter((c) => c.path === "/api/auth/pairing-token")).toMatchObject([{ vm: "two", auth: "Bearer admin-two" }]);
  expect(t.calls.filter((c) => c.path === "/oauth/mcp/token")).toHaveLength(1);
  expect((await value(await call("t3_project_list", {}))).projects).toEqual([{ id: "shared" }, { id: "two" }]);
  expect(t.wakes).toEqual(["two"]);
  t.restart();
  expect((await read()).status).toBe(200);
  expect(t.calls.filter((c) => c.path === "/oauth/mcp/token")).toHaveLength(1);
  expect((await value(await call("t3_project_read", { projectId: "shared" }))).vm).toBe("one");
  expect(t.calls.filter((c) => c.path === "/oauth/mcp/token").map((c) => c.vm)).toEqual(["two", "one"]);
  expect(t.calls.filter((c) => c.path === "/mcp").every((c) => c.auth === "Bearer peer-" + c.vm)).toBe(true);
  expect(JSON.stringify(t.settings.get("inboundPeers"))).not.toContain("peer-two");
  t.sleep("one");
  t.awake.delete("two");
  await t.send("/api/auth/pairing-links/revoke", { id }, t.manager);
  expect((await read()).status).toBe(401);
  expect(t.wakes).toEqual(["two", "one"]);
});

test("a prepared sleeper outside the snapshot needs a manager's approval at the existing level", async () => {
  const t = setup();
  t.awake.delete("two");
  const { id, call } = await t.link();
  t.sleep("two");
  t.store.claimThread("new", "two");
  const read = () => call("t3_thread_read", { threadId: "new" });
  expect((await read()).status).toBe(404);
  const add = (manager: string, extra: Wire = {}) => t.send("/api/vmbridge/peer-links/pin", { ...pin, id, ...extra }, manager);
  expect((await add(t.device)).status).toBe(403);
  expect((await add(t.manager, { access: "full-access" })).status).toBe(400);
  expect((await add(t.manager, { projectId: "missing" })).status).toBe(400);
  expect((await add(t.manager)).status).toBe(200);
  expect(t.wakes).toEqual([]);
  expect(t.calls.some((c) => c.vm === "two")).toBe(false);
  t.identities.set("two", "replacement");
  expect((await read()).status).toBe(502);
  expect(t.calls.filter((c) => c.vm === "two").map((c) => c.auth)).toEqual([null]);
  t.identities.set("two", "env-two");
  const launch = await call("t3_thread_launch", { projectId: "shared", clientRequestId: "added" });
  expect((await value(launch)).vm).toBe("two");
  expect(JSON.parse(t.calls.find((c) => c.vm === "two" && c.path === "/api/auth/pairing-token")!.body).access).toBe(access);
  await t.send("/api/auth/pairing-links/revoke", { id }, t.manager);
  expect((await add(t.manager)).status).toBe(400);
});

test("listing uses connected targets and skips sleeping or disconnected peers", async () => {
  const t = setup();
  const { call } = await t.link();
  t.sleep("one");
  const threads = async () => value(await call("t3_thread_list", { allProjects: true }));
  expect(await threads()).toMatchObject({ threads: [{ threadId: "thread-two" }], total: 1 });
  t.awake.add("one");
  t.store.updateVm("one", { state: "ready" });
  t.awake.delete("two");
  expect(await threads()).toMatchObject({ threads: [{ threadId: "thread-one" }], total: 1 });
  expect(t.wakes).toEqual([]);
});

for (const reason of ["revoked", "expired"]) {
  test(`a grant ${reason} during first use rejects the new credential and cannot be extended`, async () => {
    const t = setup();
    t.sleep("one");
    t.sleep("two");
    const { id, call } = await t.link();
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    t.pauseToken.set("one", () => {
      reached.resolve();
      return resume.promise;
    });
    const read = () => call("t3_project_read", { projectId: "shared" });
    const pending = read();
    await reached.promise;
    if (reason === "revoked") {
      await t.send("/api/auth/pairing-links/revoke", { id }, t.manager);
    } else {
      t.settings.set(
        "inboundPeers",
        t.settings.get("inboundPeers").map((grant) => ({ ...grant, expiresAt: Date.now() - 1 })),
      );
    }
    resume.resolve();
    expect((await pending).ok).toBe(false);
    expect((await read()).status).toBe(401);
    expect((await t.send("/api/vmbridge/peer-links/pin", { id, ...pin }, t.manager)).status).toBe(400);
    expect(t.calls.filter((c) => c.path === "/oauth/mcp/revoke")).toMatchObject([{ vm: "one", body: "token=peer-one" }]);
    expect(t.calls.some((c) => c.path === "/mcp")).toBe(false);
    expect(t.wakes).toEqual(["one"]);
  });
}

test("a deferred approval cannot mint a peer after the approving device loses permission", async () => {
  const t = setup();
  t.sleep("one");
  t.sleep("two");
  const { call } = await t.link();
  t.clients.setManageLinks(t.clients.authenticate(t.manager)!.id, false);
  expect((await call("t3_project_read", { projectId: "shared" })).ok).toBe(false);
  expect(t.calls.some((c) => c.auth)).toBe(false);
  expect(t.wakes).toEqual([]);
});

test("initial pairing ignores unavailable VMs and keeps a sleeping pin through a concurrent sign-in", async () => {
  const t = setup();
  t.sleep("one");
  t.sleep("two");
  t.store.updateVm("two", { state: "gone" });
  t.store.updateVm("one", { sandboxId: null });
  expect((await t.issue()).status).toBe(400);
  t.store.updateVm("one", { sandboxId: "one" });
  const { call, id } = await t.link();
  t.sleep("two");
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  t.pauseToken.set("one", () => {
    reached.resolve();
    return resume.promise;
  });
  const first = call("t3_project_read", { projectId: "shared" });
  await reached.promise;
  const added = await t.send("/api/vmbridge/peer-links/pin", { ...pin, id }, t.manager);
  resume.resolve();
  expect(added.status).toBe(200);
  expect((await value(await first)).vm).toBe("one");
  expect((await value(await call("t3_thread_launch", { projectId: "shared", clientRequestId: "concurrent" }))).vm).toBe("two");
  expect(t.wakes).toEqual(["one", "two"]);
});

test("agent reservations bind overlapping launches to the sender and survive retries without falling back", async () => {
  const t = setup();
  const { call } = await t.link();
  const path = "/api/vmbridge/links/prepare";
  const prepare = async (runId: string) => {
    const response = await t.send(path, {
      provider: "aws", projectId: "https://example.com/repo", senderEnvironmentId: "mac", threadId: "parent", runId, launch: true,
    }, t.manager);
    expect(response.status).toBe(200);
    return (await response.json() as { projectId: string }).projectId;
  };
  const a = await prepare("first");
  const b = await prepare("second");
  expect(a).not.toBe(b);
  expect(await prepare("first")).toBe(a);
  const launch = (projectId: string, clientRequestId: string, from = sender) =>
    call("t3_thread_launch", { projectId, clientRequestId }, { "t3-sender-thread": from });
  expect((await launch(a, "one", "mac/another/title")).ok).toBeFalse();
  expect((await value(await launch("shared", "ordinary"))).vm).toBe("one");
  expect((await value(await launch(b, "two"))).vm).toBe("two");
  t.restart();
  expect((await value(await launch(a, "one"))).vm).toBe("two");
  expect((await value(await launch(a, "one"))).vm).toBe("two");
  expect((await launch(a, "unrelated")).ok).toBeFalse();
  expect((await launch(b, "one")).ok).toBeFalse();
  expect(t.calls.filter((r) => r.body.includes('"t3_thread_launch"')).every((r) => r.body.includes('"projectId":"shared"'))).toBeTrue();
  const expired = await prepare("expired");
  t.settings.set("incomingRuns", t.settings.get("incomingRuns").map((row) => ({ ...row, expiresAt: 1 })));
  expect((await launch(expired, "expired")).ok).toBeFalse();
  const denied = await prepare("denied");
  t.clients.setManageLinks(t.clients.authenticate(t.manager)!.id, false);
  expect((await launch(denied, "denied")).ok).toBeFalse();
});

test("a prepared VM needs explicit approval for the exact link that tried to use it", async () => {
  const t = setup();
  t.awake.delete("two");
  const { call, id } = await t.link();
  const other = await t.link();
  t.awake.add("two");
  const prepare = async () => {
    const response = await t.send("/api/vmbridge/links/prepare", {
      provider: "aws", projectId: "shared", senderEnvironmentId: "mac", threadId: "parent", runId: "build", launch: true,
    }, t.manager);
    return await response.json() as { projectId: string; extension?: { id: string } };
  };
  const { projectId, extension } = await prepare();
  expect(extension).toBeUndefined();
  const add = (extra: Wire = {}) => t.send("/api/vmbridge/peer-links/pin", {
    id, access, vmId: "two", environmentId: "env-two", launchProjectId: projectId, ...extra,
  }, t.manager);
  expect((await add()).status).toBe(400);
  const launch = () => call("t3_thread_launch", { projectId, clientRequestId: "build" });
  expect(await (await launch()).json()).toMatchObject({ result: { isError: true } });
  expect((await prepare()).extension).toMatchObject({ id, access, environmentId: "env-two" });
  expect((await add({ id: other.id })).status).toBe(400);
  expect((await add({ access: "full-access" })).status).toBe(400);
  expect((await add({ environmentId: "replacement" })).status).toBe(400);
  expect((await add()).status).toBe(200);
  expect((await prepare()).extension).toBeUndefined();
  expect((await value(await call("t3_thread_launch", { projectId: "shared", clientRequestId: "ordinary" }))).vm).toBe("one");
  expect((await value(await launch())).vm).toBe("two");
});
