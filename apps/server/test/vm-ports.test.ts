import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSocket } from "../src/bun/socket.ts";
import type { Viewer } from "../src/gateway/relay.ts";
import { portTarget, VmPorts } from "../src/gateway/vm-ports.ts";
import { start } from "../src/index.ts";
import { testEncryption } from "./key.ts";

const vm = "d35bb0000001";
const other = "0e43b8000002";
const dashboard = new URL("http://localhost:3774/admin/api/vms");
const host = (port = 5173, id = vm) => `port-${port}-${id}.localhost:3774`;

test("only a port's own address on this machine or the set domain is a VM's to answer", () => {
  const target = (address: string, domain?: string) => portTarget(new URL(address), domain);
  expect(target(`http://${host()}/dashboard`)).toEqual({ vmId: vm, port: 5173 });
  expect(target(`https://port-80-${vm}.oc.example.com/`, "oc.example.com")).toEqual({ vmId: vm, port: 80 });
  for (const address of ["http://localhost:3774/", `https://port-80-${vm}.oc.example.com/`, `https://port-80-${vm}.evil.example/`, `http://port-0-${vm}.localhost/`, `http://port-80-nothex.localhost/`, `http://x.port-80-${vm}.localhost/`]) {
    expect(target(address)).toBeNull();
  }
});

describe("a dev server on a VM", () => {
  const seen: { path: string; headers: Record<string, string>; body: string }[] = [];
  const touched: string[] = [];
  let preview: "up" | "asleep" | "down" = "up";
  let distrustedAt = 0;
  const dev = Bun.serve<Record<string, string>>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const { pathname, search } = new URL(request.url);
      if (pathname === "/hmr") return server.upgrade(request, { data: Object.fromEntries(request.headers) }) ? undefined : new Response(null, { status: 400 });
      seen.push({ path: pathname + search, headers: Object.fromEntries(request.headers), body: await request.text() });
      if (pathname === "/stream") return new Response(new ReadableStream({ start: (controller) => controller.enqueue("first") }));
      if (pathname === "/login") {
        const headers = new Headers({ location: "http://localhost:5173/home?a=1" });
        for (const cookie of ["app=1; Domain=oc.example.com; Path=/", "vmb_port=stolen"]) headers.append("set-cookie", cookie);
        return new Response(null, { status: 302, headers });
      }
      return new Response("the app", { headers: { "content-type": "text/html" } });
    },
    websocket: { open: (socket) => void socket.send(JSON.stringify(socket.data)), message() {} },
  });
  afterAll(() => void dev.stop(true));

  const make = (domain?: string) =>
    new VmPorts(
      { encryption: testEncryption, lastDistrusted: (id) => (id === vm ? distrustedAt : 0) },
      {
        portPreview: async () => (preview === "asleep" ? null : { url: preview === "up" ? `http://127.0.0.1:${dev.port}` : "http://127.0.0.1:1", headers: { "x-preview": "private" } }),
        openSocket,
        touch: (id) => void touched.push(id),
        lease: () => () => {},
      },
      { portsOf: async (id) => (id === vm ? [3773, 4096, 4797, 5173, 8080] : [5173]) },
      domain,
    );
  const ports = make();
  const ask = (path: string, headers: Record<string, string> = {}, init: RequestInit = {}, to = host(), gateway = ports) => {
    const url = new URL(`http://${to}${path}`);
    return gateway.fetch(new Request(url.href, { ...init, headers }), portTarget(url, "oc.example.com")!, () => null) as Promise<Response>;
  };
  /** Follows a link from the dashboard as a browser does, and gives the cookie it got. */
  const signIn = async (port = 5173) => {
    const link = new URL((await ports.link(vm, port, dashboard))!);
    const answer = await ask(link.pathname + link.search, {}, {}, link.host);
    return { link, answer, cookie: answer.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };

  test("is listed without VM Bridge's own ports, and linked only while it listens and has an address of its own", async () => {
    expect(await ports.list(vm)).toEqual([5173, 8080]);
    expect(new URL((await ports.link(vm, 5173, dashboard))!).host).toBe(host());
    expect(await ports.link(vm, 3773, dashboard)).toBeNull();
    expect(await ports.link(vm, 9999, dashboard)).toBeNull();
    for (const address of ["http://192.168.1.20:3774/", "https://bridge.tail1234.ts.net/", "https://abc.trycloudflare.com/"]) {
      expect(ports.openable(new URL(address))).toBe(false);
      expect(await ports.link(vm, 5173, new URL(address))).toBeNull();
      expect(new URL((await make("oc.example.com").link(vm, 5173, new URL(address)))!).origin).toBe(`https://port-5173-${vm}.oc.example.com`);
    }
  });

  test("opens with a link that works once, for its own port of its own VM", async () => {
    const { link, answer, cookie } = await signIn();
    expect([answer.status, answer.headers.get("location")]).toEqual([302, "/"]);
    expect(answer.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Lax");
    expect((await ask("/", { cookie })).status).toBe(200);
    expect((await ask(link.pathname + link.search)).status).toBe(403);
    const next = new URL((await ports.link(vm, 5173, dashboard))!);
    for (const elsewhere of [host(8080), host(5173, other)]) {
      expect((await ask(next.pathname + next.search, {}, {}, elsewhere)).status).toBe(403);
      expect((await ask("/", { cookie }, {}, elsewhere)).status).toBe(403);
    }
    expect((await ask("/")).status).toBe(403);
    // Its time is part of what is signed.
    expect((await ask("/", { cookie: cookie.replace(/=\d/, "=9") })).status).toBe(403);
    // Not even signed in, which nothing gives out.
    expect((await ask("/", { cookie }, {}, host(3773))).status).toBe(403);
  });

  test("answers its own pages and links to them, and no other page, such as one from another VM", async () => {
    const { cookie } = await signIn();
    const from = (site: string, mode: string, dest: string) => ({ cookie, "sec-fetch-site": site, "sec-fetch-mode": mode, "sec-fetch-dest": dest });
    const status = async (headers: Record<string, string>, init?: RequestInit) => (await ask("/", headers, init)).status;
    expect(await status({ cookie, origin: `http://${host()}` }, { method: "POST", body: "a" })).toBe(200);
    expect(await status(from("same-origin", "cors", "empty"))).toBe(200);
    expect(await status(from("cross-site", "navigate", "document"))).toBe(200);
    expect(await status(from("same-site", "no-cors", "script"))).toBe(403);
    expect(await status(from("same-site", "navigate", "iframe"))).toBe(403);
    expect(await status({ cookie, origin: `http://${host(5173, other)}` }, { method: "POST", body: "a" })).toBe(403);
  });

  test("gets the app's requests as if asked on localhost, without VM Bridge's cookies", async () => {
    const { cookie } = await signIn();
    seen.length = 0;
    const mixed = `${cookie}; vmbridge_session=dashboard; app=1`;
    await ask("/api/save?x=1", { cookie: mixed, origin: `http://${host()}`, authorization: "Bearer app" }, { method: "POST", body: "saved" });
    expect(seen).toMatchObject([{ path: "/api/save?x=1", body: "saved", headers: { cookie: "app=1", origin: "http://localhost:5173", authorization: "Bearer app", "x-preview": "private" } }]);
    expect(touched).toContain(vm);
    const login = await ask("/login", { cookie });
    // Back to the page's own address, and no cookie for the others on the domain or in place of VM Bridge's.
    expect(login.headers.get("location")).toBe("/home?a=1");
    expect(login.headers.getSetCookie()).toEqual(["app=1; Path=/"]);
  });

  test("gets its WebSockets with the subprotocol and cookies the page sent", async () => {
    const { cookie } = await signIn();
    const got = Promise.withResolvers<string>();
    const url = new URL(`http://${host()}/hmr`);
    const request = new Request(url.href, { headers: { upgrade: "websocket", cookie: `${cookie}; app=1`, origin: `http://${host()}`, "sec-websocket-protocol": "vite-hmr" } });
    const accept = (_: Request, viewer: Viewer) => void viewer.opened({ send: (data) => got.resolve(String(data)), sendText: (data) => got.resolve(data), close() {} });
    await ports.fetch(request, portTarget(url)!, accept);
    expect(JSON.parse(await got.promise)).toMatchObject({ "sec-websocket-protocol": "vite-hmr", cookie: "app=1", "x-preview": "private" });
  });

  test("ends with every page, socket and link once the VM is not trusted, for good", async () => {
    const { cookie } = await signIn();
    const unused = new URL((await ports.link(vm, 5173, dashboard))!);
    const stream = await ask("/stream", { cookie });
    const reader = stream.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    const [opened, closed] = [Promise.withResolvers<void>(), Promise.withResolvers<number>()];
    const url = new URL(`http://${host()}/hmr`);
    const request = new Request(url.href, { headers: { upgrade: "websocket", cookie, origin: `http://${host()}` } });
    await ports.fetch(request, portTarget(url)!, (_, viewer) => void viewer.opened({ send: () => opened.resolve(), sendText: () => opened.resolve(), close: (code) => closed.resolve(code!) }));
    await opened.promise;
    try {
      distrustedAt = Date.now();
      ports.end(vm);
      expect(await closed.promise).toBe(1001);
      await expect(reader.read()).rejects.toThrow();
      // The user trusts it again: what was opened before stays closed, and a new link works.
      await Bun.sleep(2);
      expect((await ask("/", { cookie })).status).toBe(403);
      expect((await ask(unused.pathname + unused.search)).status).toBe(403);
      expect((await ask("/", { cookie: (await signIn()).cookie })).status).toBe(200);
    } finally {
      distrustedAt = 0;
    }
  });

  test("says when the VM sleeps or nothing answers, without the preview's address", async () => {
    const { cookie } = await signIn();
    try {
      preview = "asleep";
      const asleep = await ask("/", { cookie });
      expect([asleep.status, await asleep.text()]).toEqual([503, expect.stringContaining("This VM is asleep")]);
      preview = "down";
      const down = await ask("/", { cookie });
      const text = await down.text();
      expect([down.status, text]).toEqual([502, expect.stringContaining("Nothing answered on port 5173")]);
      expect(text).not.toContain("127.0.0.1");
    } finally {
      preview = "up";
    }
  });
});

describe("the running server", () => {
  let dir: string;
  let bridge: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "vmbridge-ports-"));
    bridge = await start({ dir, host: "127.0.0.1", port: 0 });
  });
  afterAll(async () => {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("never answers for the dashboard, its API, T3 or OpenCode at a VM port's address", async () => {
    for (const path of ["/", "/dashboard", "/admin/api/auth", "/oauth/token", "/api/orchestration/shell", "/opencode/p1/", "/ws", "/registerSW.js"]) {
      const response = await fetch(`http://127.0.0.1:${bridge.port}${path}`, { headers: { host: `port-5173-${vm}.localhost:${bridge.port}`, "service-worker": "script" }, redirect: "manual" });
      expect({ path, status: response.status, text: await response.text() }).toEqual({ path, status: 403, text: expect.stringContaining("Open this from the dashboard") });
    }
  });

  test("the dashboard's own address serves no VM's port, and its links need the dashboard's sign-in", async () => {
    const get = (path: string) => fetch(`http://127.0.0.1:${bridge.port}${path}`, { redirect: "manual" });
    expect((await get(`/admin/api/vms/${vm}/ports/5173`)).status).toBe(401);
    expect((await get("/.vmbridge/open?ticket=x")).status).toBe(404);
  });
});
