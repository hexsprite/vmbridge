import { EventEmitter } from "node:events";
import { connect, type Socket } from "node:net";
import { expect, test } from "bun:test";
import { providerIds } from "@vmbridge/contracts";
import { hashToken } from "../src/auth/tokens.ts";
import { PrivatePeers } from "../src/bun/peer-routes.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { openSocket } from "../src/bun/socket.ts";
import type { Fleet } from "../src/fleet.ts";
import { mcpUpstream } from "../src/gateway/mcp-upstream.ts";
import { destination } from "../src/gateway/peer-target.ts";
import { Hub } from "../src/gateway/hub.ts";
import { providers } from "../src/providers/index.ts";
import type { Box } from "../src/providers/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import { Backend } from "../src/vm/backend.ts";
import { descriptor, targetOrigin } from "../src/vm/peer-agent.ts";
import { testEncryption } from "./key.ts";

// Run the real helper on loopback. Daytona supplies stdin through a temporary file.
function sandbox(provider: string, origin: string) {
  const local = (script: string) => script.replaceAll(targetOrigin, origin).replace("setsid nohup", Bun.which("setsid") ? "setsid nohup" : "nohup");
  return {
    provider,
    files: { write: (path: string, text: string) => Bun.write(path, local(text), { mode: 0o600 }) },
    async run(command: string, options: { stdin?: string }) {
      const child = Bun.spawn(["bash", "-c", command], { stdin: Buffer.from(local(options.stdin ?? "")), stdout: "pipe", stderr: "pipe" });
      const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { ok: exitCode === 0, stdout, stderr, exitCode };
    },
  } as unknown as Box;
}

// T3's tunnel connects to a loopback port before upgrading, then copies raw TCP bytes.
function preview() {
  const calls: { path: string; authorization: string | null; cookie: string | null; daytona: string | null }[] = [];
  const server = Bun.serve<Socket>({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      const authorization = request.headers.get("authorization");
      const cookie = request.headers.get("cookie");
      const daytona = request.headers.get("x-daytona-preview-token");
      calls.push({ path: url.pathname, authorization, cookie, daytona });
      if (url.searchParams.get("preview") !== "provider-query") return new Response(null, { status: 403 });
      if (url.pathname === "/api/auth/websocket-ticket/media") return Response.json({ ticket: "media-only" });
      if (url.pathname !== "/api/preview/tunnel" || url.searchParams.get("wsTicket") !== "media-only") return new Response(null, { status: 403 });
      const tcp = connect(Number(url.searchParams.get("port")), "127.0.0.1");
      await new Promise<void>((resolve, reject) => tcp.once("connect", resolve).once("error", reject));
      if (!server.upgrade(request, { data: tcp })) tcp.destroy();
    },
    websocket: {
      backpressureLimit: 1024 * 1024,
      open(socket) {
        // Match T3's tunnel pump. Continuing past backpressure drops frames on large bundles.
        socket.data.on("data", (bytes) => {
          if (socket.send(bytes) === -1) socket.data.pause();
        });
        socket.data.on("close", () => socket.close());
      },
      drain(socket) { socket.data.resume(); },
      message(socket, bytes) { socket.data.write(bytes); },
      close(socket) { socket.data.destroy(); },
    },
  });
  const url = server.url.origin + "/?preview=provider-query";
  const source = new Backend("daytona", { url, headers: { "X-Daytona-Preview-Token": "daytona-secret" } }, "src-admin", openSocket, "daytona");
  const target = new Backend("superserve", { url, headers: { Authorization: "Bearer provider", Cookie: "proxy=cookie" } }, "dst-admin", openSocket, "superserve");
  return { calls, server, source, target };
}

function setup(origin: string) {
  const db = openDatabase(":memory:");
  const store = new Store(db, testEncryption);
  const settings = new Settings(db);
  for (const id of providerIds) {
    store.insertVm({ id, name: id, provider: id, size: providers[id].defaultSize, state: "ready", createdAt: 0 });
    store.updateVm(id, { sandboxId: id });
    store.saveSnapshot(id, "config", { environment: { environmentId: id } });
  }
  const { calls, server, source, target } = preview();
  const fleet = Object.assign(new EventEmitter(), {
    driver: () => ({}),
    box: (id: string) => sandbox(id, origin),
    backend: (id: string) => id === "daytona" ? source : target,
    ensure: async (id: string) => id === "daytona" ? source : target,
  }) as unknown as Fleet;
  const hub = new Hub(store, settings, fleet, { record() {} } as unknown as Traffic, { get: () => null, lastDisk: () => null });
  const routes = new PrivatePeers(hub, async () => undefined);
  return {
    hub, routes, calls, settings,
    [Symbol.dispose]() { routes.close(); hub.close(); db.close(); void server.stop(true); },
  };
}

async function reachable(url: string, expected: boolean) {
  for (let i = 0; i < 100; i++) {
    const answered = await fetch(url, { signal: AbortSignal.timeout(500) }).then(() => true, () => false);
    if (answered === expected) return;
    await Bun.sleep(20);
  }
  throw new Error("The private port did not change state.");
}

test("Daytona to an Authorization preview keeps provider, administrator and link credentials separate", async () => {
  let environmentId = "superserve";
  const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
  const finish = Promise.withResolvers<void>();
  using target = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === descriptor) return Response.json({ environmentId });
      requests.push({ url: url.pathname + url.search, headers: Object.fromEntries(request.headers), body: await request.text() });
      if (url.pathname === "/oauth/mcp/decision") return Response.json({ redirectTo: "http://localhost/?code=exchange" });
      if (url.pathname === "/oauth/mcp/token") return Response.json({ access_token: "peer-secret" });
      if (url.pathname.endsWith("/stream")) return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(Buffer.from("first"));
          await finish.promise;
          controller.enqueue(Buffer.from("second"));
          controller.close();
        },
      }));
      return Response.json({ ok: true }, { headers: { "Set-Cookie": "private", "mcp-session-id": "session" } });
    },
  });
  using t = setup(target.url.origin);
  for (const id of providerIds) expect(t.routes.supported(id)).toBeTrue();
  const access = "approval-required";
  const { url, ticket } = await t.routes.prepare("daytona", "superserve", environmentId, "real-code", access);
  // From 32768 up, a connection in the VM may already use the port, and the link then cannot open.
  expect(Number(new URL(url).port)).toBeLessThan(32_768);
  const post = (path: string, body: string, headers = {}) => fetch(url + path, { method: "POST", body, headers });
  expect((await post("/api/auth/pairing-token", "")).status).toBe(403);
  expect((await post("/mcp", "")).status).toBe(403);
  expect((await post("/mcp", "", { authorization: "Bearer unpaired" })).status).toBe(403);
  expect((await post("/oauth/mcp/register", "", { origin: "https://untrusted.test" })).status).toBe(403);
  const decision = JSON.stringify({ authorization: {}, decision: { code: ticket, access, _tag: "pairing-code" } });
  expect((await post("/oauth/mcp/decision", decision)).status).toBe(200);
  expect((await post("/oauth/mcp/decision", decision)).status).toBe(403);
  expect(JSON.parse(requests[0]!.body)).toMatchObject({ decision: { code: "real-code" }, authorization: { resource: targetOrigin + "/mcp" } });
  expect((await post("/oauth/mcp/token", "code=other")).status).toBe(403);
  expect(await (await post("/oauth/mcp/token", "code=exchange")).json()).toEqual({ access_token: "peer-secret" });
  expect((await post("/oauth/mcp/token", "code=exchange")).status).toBe(403);
  expect((await post("/oauth/mcp/revoke", "token=wrong")).status).toBe(403);
  expect((await post("/mcp", "", { authorization: "Bearer wrong" })).status).toBe(403);
  const headers = { authorization: "Bearer peer-secret", "t3-mode-limit": access, cookie: "source-cookie" };
  const response = await post("/mcp?ignored", "x".repeat(180000), headers);
  expect(response.headers.has("set-cookie")).toBeFalse();
  expect(response.headers.get("mcp-session-id")).toBe("session");
  expect(requests.at(-1)).toMatchObject({ url: "/mcp", headers: { authorization: "Bearer peer-secret", "t3-mode-limit": access } });
  expect(requests.at(-1)!.body.length).toBe(180000);
  expect(JSON.stringify(requests)).not.toMatch(/provider|admin|source-cookie|daytona-secret/);
  expect(JSON.stringify(t.settings.get("peerRoutes"))).not.toMatch(/secret|real-code|exchange|admin/);
  expect(t.calls).toContainEqual({ path: "/api/auth/websocket-ticket/media", authorization: "Bearer src-admin", cookie: null, daytona: "daytona-secret" });
  expect(t.calls).toContainEqual({ path: "/api/auth/websocket-ticket/media", authorization: "Bearer provider",
    cookie: "proxy=cookie; t3_session_" + hashToken("superserve").slice(0, 12) + "=dst-admin", daytona: null });
  expect(t.calls.filter((call) => call.path === "/api/preview/tunnel").every((call) => !JSON.stringify(call).includes("admin"))).toBeTrue();
  const upload = "/api/attachments/upload/claims." + "a".repeat(43);
  const bundle = { ...headers, "content-type": "application/x-git-bundle" };
  expect((await post(upload + "?extra", "bundle", bundle)).status).toBe(403);
  expect((await post(upload, "bundle", bundle)).ok).toBeTrue();
  expect(requests.at(-1)).toMatchObject({ url: upload, body: "bundle" });
  expect(requests.at(-1)!.headers.authorization).toBeUndefined();
  const stream = await fetch(url + "/api/links/thread/stream?threadId=t", { headers });
  const reader = stream.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
  expect(requests.at(-1)?.url).toBe("/api/links/thread/stream?threadId=t");
  expect((await post("/mcp", "concurrent", headers)).ok).toBeTrue();
  finish.resolve();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("second");
  t.hub.emit("offline", "superserve");
  const backend = t.hub.fleet.backend;
  t.hub.fleet.backend = (id) => id === "superserve" ? undefined : backend(id);
  expect((await fetch(url + descriptor)).status).toBe(200);
  expect((await post("/mcp", "wake", headers)).status).toBe(200);
  t.hub.fleet.backend = backend;
  expect(t.calls.filter((call) => call.path === "/api/preview/tunnel")).toHaveLength(3);
  environmentId = "wrong";
  expect((await post("/mcp", "must not arrive", headers)).status).toBe(403);
  expect(requests.at(-1)?.body).toBe("wake");
  t.hub.emit("offline", "daytona");
  await reachable(url, false);
  t.hub.emit("awake", "daytona");
  await reachable(url, true);
  t.routes.remove("daytona", "superserve");
  await reachable(url, false);
  expect(t.settings.get("peerRoutes")).toEqual([]);
}, 15000);

test("an Authorization source can reach Daytona, and shutdown closes its listener and streams", async () => {
  const cancelled = Promise.withResolvers<void>();
  using target = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === descriptor) return Response.json({ environmentId: "daytona" });
      request.signal.addEventListener("abort", () => cancelled.resolve());
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from("line")); } }));
    },
  });
  using t = setup(target.url.origin);
  const { url } = await t.routes.prepare("superserve", "daytona", "daytona", "code", "approval-required");
  expect((await (await fetch(url + descriptor)).json())).toEqual({ environmentId: "daytona" });
  t.settings.set("peerRoutes", t.settings.get("peerRoutes").map((route) => ({ ...route, bearerHash: hashToken("Bearer peer") })));
  const stream = await fetch(url + "/api/links/thread/stream", { headers: { authorization: "Bearer peer" } });
  const reader = stream.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("line");
  t.routes.close();
  await cancelled.promise;
  await reachable(url, false);
}, 15000);

test("a failed private channel drops the provisional route and hides provider errors", async () => {
  using t = setup("http://127.0.0.1:1");
  t.hub.fleet.box = () => ({ run: async () => { throw new Error("private provider token"); } }) as unknown as Box;
  await expect(t.routes.prepare("superserve", "daytona", "daytona", "code", "approval-required")).rejects.toThrow("Could not open the private peer port.");
  expect(t.settings.get("peerRoutes")).toEqual([]);
});

test("inbound calls through an Authorization preview send only the native peer bearer", async () => {
  const caps = { mcpModeLimitHeader: true, linkFence: true, peerLinkPairingCodes: true, linkThreadStream: true };
  const environmentId = "superserve";
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === descriptor) return Response.json({ environmentId, capabilities: caps });
      return Response.json([request.headers.get("authorization"), request.headers.get("cookie")]);
    },
  });
  using t = setup(server.url.origin);
  const target = { vmId: environmentId, environmentId, sealed: "" };
  for (let i = 0; i < 2; i++) {
    const { send, resource } = await destination(t.hub, target, AbortSignal.timeout(5000));
    expect(resource).toBe(targetOrigin + "/mcp");
    const result = await send("/mcp", "{}", new Headers({ authorization: "Bearer scoped-peer" }));
    expect(await result.json()).toEqual(["Bearer scoped-peer", null]);
  }
  expect(t.calls.filter((call) => call.path === "/api/preview/tunnel")).toHaveLength(1);
});

test("signed bundles cross both helpers in one POST up to 50 MiB, other requests stop at 16 MiB", async () => {
  const MiB = 1024 * 1024;
  const upload = "/api/attachments/upload/claims." + "a".repeat(43);
  const bundle = new Headers({ "content-type": "application/x-git-bundle", authorization: "Bearer peer", cookie: "source" });
  let environmentId = "superserve";
  const capabilities = { mcpModeLimitHeader: true, linkFence: true, peerLinkPairingCodes: true, linkThreadStream: true };
  const received: { path: string; headers: Headers; hash: string }[] = [];
  const attempts: string[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 60 * MiB,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === descriptor) return Response.json({ environmentId, capabilities });
      attempts.push(path);
      if (received.some((item) => item.path === path)) return new Response(null, { status: 404 });
      const hash = new Bun.CryptoHasher("sha256");
      for await (const chunk of request.body!) hash.update(chunk);
      received.push({ path, headers: request.headers, hash: hash.digest("hex") });
      return new Response(null, { status: 204 });
    },
  });
  using t = setup(server.url.origin);
  const { url } = await t.routes.prepare("daytona", "superserve", environmentId, "code", "approval-required");
  const post = (path: string, body: Uint8Array | ReadableStream<Uint8Array>) => fetch(url + path, { method: "POST", body, headers: bundle });
  expect((await post(upload, new Uint8Array(1))).status).toBe(403);
  t.settings.set("peerRoutes", t.settings.get("peerRoutes").map((route) => ({ ...route, bearerHash: hashToken("Bearer peer") })));
  const bytes = Buffer.alloc(50 * MiB + 1);
  for (let i = 0; i + 4 <= bytes.length; i += 4096) bytes.writeUInt32LE(i, i);
  const full = bytes.subarray(0, 50 * MiB);
  expect((await post(upload, full)).status).toBe(204);
  expect(attempts).toEqual([upload]);
  expect(received[0]!.hash).toBe(new Bun.CryptoHasher("sha256").update(full).digest("hex"));
  expect(received[0]!.headers.get("content-type")).toBe("application/x-git-bundle");
  expect(received[0]!.headers.has("authorization")).toBeFalse();
  expect(received[0]!.headers.has("cookie")).toBeFalse();
  expect((await post(upload, full.subarray(0, 2 * MiB))).status).toBe(404);
  expect((await post(upload, bytes)).status).toBe(413);
  const chunked = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += MiB) controller.enqueue(bytes.subarray(i, i + MiB));
      controller.close();
    },
  });
  expect((await post(upload, chunked)).status).toBe(413);
  expect((await post("/mcp", bytes.subarray(0, 16 * MiB + 1))).status).toBe(413);
  expect(attempts).toEqual([upload, upload]);
  expect((await post("/mcp", bytes.subarray(0, 16 * MiB))).status).toBe(204);
  const inbound = upload.replace("claims", "inbound");
  const { send } = await destination(t.hub, { vmId: environmentId, environmentId, sealed: "" }, AbortSignal.timeout(15000));
  const data = bytes.buffer.slice(0, 17 * MiB);
  expect(() => send(inbound, bytes.buffer, bundle)).toThrow();
  expect(() => send(inbound + "?extra", data, bundle)).toThrow();
  expect(() => send(inbound, data, new Headers({ "content-type": "text/plain" }))).toThrow();
  expect(() => send("/mcp", data, bundle)).toThrow();
  expect((await send(inbound, data, bundle)).status).toBe(204);
  expect(received.at(-1)!.hash).toBe(new Bun.CryptoHasher("sha256").update(data).digest("hex"));
  expect(received.at(-1)!.headers.has("authorization")).toBeFalse();
  environmentId = "replaced";
  expect((await send(upload.replace("claims", "wrong"), data, bundle)).status).toBe(403);
  expect(attempts).toEqual([upload, upload, "/mcp", inbound]);
}, 30000);

test("cancelling a bundle aborts its native POST without disconnecting other peer traffic", async () => {
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === descriptor) return Response.json({ environmentId: "superserve" });
      request.signal.addEventListener("abort", () => cancelled.resolve());
      await request.body!.getReader().read();
      started.resolve();
      await cancelled.promise;
      return new Response(null, { status: 204 });
    },
  });
  using t = setup(server.url.origin);
  const { url } = await t.routes.prepare("daytona", "superserve", "superserve", "code", "approval-required");
  t.settings.set("peerRoutes", t.settings.get("peerRoutes").map((route) => ({ ...route, bearerHash: hashToken("Bearer peer") })));
  const controller = new AbortController();
  const pending = fetch(url + "/api/attachments/upload/claims." + "a".repeat(43), {
    method: "POST", body: new Uint8Array(17 * 1024 * 1024), headers: { "content-type": "application/x-git-bundle" }, signal: controller.signal,
  });
  await started.promise;
  controller.abort();
  await expect(pending).rejects.toThrow();
  await cancelled.promise;
  expect((await fetch(url + descriptor)).status).toBe(200);
  expect(t.calls.filter((call) => call.path === "/api/preview/tunnel")).toHaveLength(2);
}, 15000);

test("provider sessions cross an Authorization preview only inside the verified loopback channel", async () => {
  let environmentId = "superserve";
  const requests: { method: string; url: string; headers: Record<string, string>; body: string }[] = [];
  const cancelled = Promise.withResolvers<void>();
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      if (pathname === descriptor) return Response.json({ environmentId });
      requests.push({ method: request.method, url: pathname + search, headers: Object.fromEntries(request.headers), body: await request.text() });
      if (request.headers.get("mcp-session-id") === "stream") {
        request.signal.addEventListener("abort", () => cancelled.resolve());
        return new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from("first")); } }));
      }
      return new Response("data: hello\n\n", {
        headers: { "content-type": "text/event-stream", "mcp-session-id": "session", "mcp-extra": "ok", "set-cookie": "private" },
      });
    },
  });
  using t = setup(server.url.origin);
  const settings = { mcpGatewayEnabled: true, mcpServers: { docs: { enabled: true, transport: { type: "http", url: "https://docs.example" } } } };
  t.hub.nativeConfig("superserve")!.settings = settings;
  t.hub.nativeConfig("daytona")!.settings = settings;
  const authorization = "Bearer " + "a".repeat(43);
  const request = (method: string) => new Request("http://bridge/mcp/up/docs--superserve?ignored", {
    method, headers: { authorization, "last-event-id": "42", "mcp-protocol-version": "2025-11-25", "mcp-extra": "keep", cookie: "customer", "t3-mode-limit": "auto" },
    body: method === "POST" ? "body" : undefined,
  });
  expect((await mcpUpstream(t.hub, request("POST"), "docs")).status).toBe(401);
  for (const method of ["POST", "GET", "DELETE"]) {
    const result = await mcpUpstream(t.hub, request(method), "docs--superserve");
    expect(await result.text()).toBe("data: hello\n\n");
    expect(result.headers.get("mcp-session-id")).toBe("session");
    expect(result.headers.get("mcp-extra")).toBe("ok");
    expect(result.headers.has("set-cookie")).toBeFalse();
    expect(requests.at(-1)).toMatchObject({
      method, url: "/mcp/up/docs", body: method === "POST" ? "body" : "",
      headers: { authorization, "last-event-id": "42", "mcp-protocol-version": "2025-11-25", "mcp-extra": "keep" },
    });
  }
  expect(JSON.stringify(requests)).not.toMatch(/admin|provider|customer|t3-mode-limit|cookie/);
  expect(JSON.stringify(t.calls)).not.toContain(authorization);
  expect(t.calls.filter((call) => call.path === "/api/preview/tunnel")).toHaveLength(1);
  const stream = request("GET");
  stream.headers.set("mcp-session-id", "stream");
  const response = await mcpUpstream(t.hub, stream, "docs--superserve");
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
  await reader.cancel();
  await cancelled.promise;
  environmentId = "replacement";
  expect((await mcpUpstream(t.hub, request("POST"), "docs--superserve")).status).toBe(403);
  expect(requests).toHaveLength(4);
});
