import { EventEmitter } from "node:events";
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenCodeLaunchEvent } from "@vmbridge/contracts";
import { Clients } from "../src/auth/clients.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { openSocket } from "../src/bun/socket.ts";
import { Fleet } from "../src/fleet.ts";
import { matchOpenCodeRequest, OpenCodeGateway, promptText } from "../src/gateway/opencode.ts";
import { issueSession, projectHost, projectLabel, renewedSession, sessionSeconds } from "../src/gateway/opencode-auth.ts";
import { dashboardKey, databasePath, start } from "../src/index.ts";
import { Store, type ProjectRow } from "../src/store.ts";
import { Traffic } from "../src/traffic.ts";
import { OpenCodeServer } from "../src/vm/opencode.ts";
import { openCodeCliVersion } from "../src/vm/runtime.ts";
import type { Viewer } from "../src/gateway/relay.ts";
import { testEncryption } from "./key.ts";

const projectPassword = "project-pass-1";
const vmPassword = "vm-pass-9f2c";
const previewToken = "preview-token-77ab";
const previewHeader = "preview-header-31cd";
const secrets = [vmPassword, previewToken, previewHeader, "127.0.0.1"];

/** Headers that a browser applies to the whole address an answer came from. */
const addressHeaders = {
  "clear-site-data": '"cookies"',
  "service-worker-allowed": "/",
  "strict-transport-security": "max-age=600",
  "alt-svc": 'h3=":1"',
  nel: "{}",
  "report-to": "{}",
};
const sidebar = { "x-vmbridge-sidebar": "1" };

/** What the VM's OpenCode was asked. */
let asked: { path: string; headers: Headers }[] = [];
let upstreamStatus = 200;
const vm = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === "/api/socket" && server.upgrade(request)) return;
    asked.push({ path: url.pathname + url.search, headers: request.headers });
    if (url.pathname === "/api/info" && url.searchParams.has("probe")) {
      return Response.json({ version: openCodeCliVersion, pid: 123, urls: [url.origin] });
    }
    if (url.pathname === "/api/page") {
      return new Response("<title>VM page</title>", { status: upstreamStatus, headers: { "content-type": "text/html", ...addressHeaders } });
    }
    if (url.pathname === "/api/pty/1/connect-token") {
      return Response.json({ data: { ticket: "pty-ticket", expires_in: 60 }, extra: "kept" }, { status: 201 });
    }
    if (url.pathname === "/api/experimental/machine/file/ticket") {
      return Response.json({ data: { url: "/api/experimental/machine/file/read?ticket=file-ticket", expires: Date.now() + 60_000 } });
    }
    if (url.pathname === "/api/experimental/space/subscribe" || (request.method === "POST" && url.pathname === "/api/session")) {
      return Response.json(await request.json());
    }
    if (url.pathname === "/api/download") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1]));
            request.signal.addEventListener("abort", () => controller.close(), { once: true });
          },
        }),
      );
    }
    if (url.pathname === "/api/event") {
      // Two of OpenCode's events split across chunks. With `hold`, the stream stays open after them.
      const chunks = ['data: {"id":"evt_1","type":"server.', 'connected","data":{"stream":"actual-stream"}}\n\n', 'data: {"id":', '"evt_2",'];
      if (!url.searchParams.has("partial")) chunks.push('"type":"x","data":{}}\n\n');
      return new Response(
        new ReadableStream({
          async pull(controller) {
            const chunk = chunks.shift();
            if (chunk) controller.enqueue(new TextEncoder().encode(chunk));
            else if (url.searchParams.has("hold")) await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
            else controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return Response.json({ path: url.pathname }, { status: upstreamStatus, headers: { "set-cookie": `session=${vmPassword}` } });
  },
  websocket: {
    open(socket) {
      socket.send("connected");
    },
    message(socket, message) {
      socket.send(message);
    },
  },
});
afterAll(() => vm.stop(true));

const preview = (port: number) => ({ url: `http://127.0.0.1:${port}/?preview_token=${previewToken}`, headers: { "x-preview": previewHeader } });

/** `startMs` is how long starting OpenCode takes, as after a wake. A started server is kept until it is forgotten, as Fleet keeps it. */
function setup({ awake = true, wakeMs = 0, wakeWaitMs = 1_000, port = vm.port, startMs = 0, domain = "" } = {}) {
  const db = openDatabase(":memory:");
  const store = new Store(db, testEncryption);
  store.insertVm({ id: "vm1", provider: "instabox", name: "vm1", size: "4x8", state: awake ? "ready" : "sleeping", createdAt: 0 });
  for (const id of ["p1", "p2"]) store.insertProject({ id, url: `https://github.com/acme/${id}.git`, branch: null, title: id, createdAt: 0 });
  store.addProjectVm("p1", "vm1");
  store.setOpenCodePassword("p1", projectPassword);
  store.setOpenCodePassword("p2", "other-pass");
  const calls = { place: [] as string[], wake: 0, forgot: 0, starts: 0, touched: 0, branch: "fix/login" as string | null };
  let up = awake;
  let kept: Promise<OpenCodeServer> | undefined;
  const start = async () => {
    calls.starts++;
    await Bun.sleep(startMs);
    return new OpenCodeServer("vm1", preview(port ?? 0), vmPassword, openSocket);
  };
  const fleet = Object.assign(new EventEmitter(), {
    machineReady: () => up,
    home: (project: ProjectRow) => project.vms[0],
    place: async (projectId: string) => {
      calls.place.push(projectId);
      return "vm1";
    },
    // OpenCode waits only for the VM to be prepared, never for T3.
    machine: async () => {
      calls.wake++;
      await Bun.sleep(wakeMs);
      up = true;
    },
    opencode: () => (kept ??= start()),
    readyOpenCode: () => null,
    runningOpenCode: () => kept ?? null,
    // What git on the VM says of the worktree, when the VM is awake.
    worktreeState: async (_vmId: string, _projectId: string, _name: string, base: string | null) =>
      up ? { branch: calls.branch, sync: { base: base ?? "main", ahead: 2, behind: 1 }, ports: [5173] } : null,
    portPreview: async () => (up ? preview(port ?? 0) : null),
    openSocket,
    lease: () => () => {},
    touch: () => {
      calls.touched++;
    },
    forgetOpenCode: (_vmId: string, server: OpenCodeServer) => {
      calls.forgot++;
      const current = kept;
      void current?.then((started) => {
        if (started === server && kept === current) kept = undefined;
      });
    },
  }) as unknown as Fleet;
  const pullRequests: { repository: string; branch: string }[] = [];
  const pullRequest = async (repository: string, branch: string) => {
    pullRequests.push({ repository, branch });
    if (branch !== "fix/login") return null;
    return { number: 7, url: `https://github.com/${repository}/pull/7`, state: "open" as const, checks: "failing" as const, review: "approved" as const };
  };
  const traffic = new Traffic(db);
  const gateway = new OpenCodeGateway(store, fleet, traffic, pullRequest, domain, wakeWaitMs);
  return { gateway, calls, store, pullRequests, fleet, traffic, clients: new Clients(db) };
}

const basic = (password: string) => `Basic ${btoa(`opencode:${password}`)}`;
const noUpgrade = () => null;

function send(gateway: OpenCodeGateway, path: string, init: RequestInit = {}) {
  return gateway.fetch(new Request(`http://bridge.test${path}`, init), noUpgrade) as Promise<Response>;
}

function readThrough(reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">) {
  const decoder = new TextDecoder();
  let buffered = "";
  return async (delimiter: string) => {
    while (!buffered.includes(delimiter)) {
      const next = await reader.read();
      if (next.done) throw new Error("Stream ended before the expected data");
      buffered += decoder.decode(next.value, { stream: true });
    }
    const end = buffered.indexOf(delimiter) + delimiter.length;
    const text = buffered.slice(0, end);
    buffered = buffered.slice(end);
    return text;
  };
}

async function openTestSocket(gateway: OpenCodeGateway, password: string) {
  const greeting = Promise.withResolvers<string>();
  const closed = Promise.withResolvers<void>();
  const headers = { authorization: basic(password), upgrade: "websocket" };
  const response = await gateway.fetch(new Request("http://bridge.test/api/socket", { headers }), (_request, viewer) => {
    viewer.opened({
      send: () => greeting.reject(new Error("Expected a text frame")),
      sendText: (text) => greeting.resolve(text),
      close: () => closed.resolve(),
    });
    return undefined;
  });
  expect(response).toBeUndefined();
  expect(await Promise.race([greeting.promise, closed.promise, Bun.sleep(1000)])).toBe("connected");
  return closed;
}

async function openHeldEvents(gateway: OpenCodeGateway, password: string) {
  const events = await send(gateway, "/api/event?hold", { headers: { authorization: basic(password) } });
  expect(events.status).toBe(200);
  expect(events.headers.get("content-type")).toBe("text/event-stream");
  const reader = events.body!.getReader();
  expect(await readThrough(reader)("\n\n")).toContain("server.connected");
  return reader;
}

async function expectNoSecrets(response: Response) {
  const text = (await response.text()) + JSON.stringify([...response.headers]);
  for (const secret of secrets) expect(text).not.toContain(secret);
}

beforeEach(() => {
  asked = [];
  upstreamStatus = 200;
});

describe("OpenCode gateway", () => {
  test("refuses a missing or wrong password, and an unknown project the same way, without asking the VM", async () => {
    const { gateway, calls } = setup();
    for (const [path, authorization] of [
      ["/opencode/p1/api/session", undefined],
      ["/opencode/p1/api/session", basic("wrong")],
      ["/opencode/p1/api/session", basic("other-pass")],
      ["/opencode/nope/api/session", basic(projectPassword)],
      ["/api/session", basic("wrong")],
    ] as const) {
      const response = await send(gateway, path, authorization ? { headers: { authorization } } : {});
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ _tag: "UnauthorizedError", message: "Authentication required" });
    }
    expect(asked).toEqual([]);
    expect(calls.place).toEqual([]);
  });

  test("strips the prefix and swaps the client's credentials for the VM's, which never come back", async () => {
    const { gateway } = setup();
    const response = await send(gateway, `/opencode/p1/api/session?directory=%2Fw&auth_token=${btoa(`opencode:${projectPassword}`)}`, {
      headers: { cookie: "mine=1" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    const [request] = asked;
    expect(request!.path).toBe(`/api/session?directory=%2Fw&preview_token=${previewToken}`);
    expect(request!.headers.get("authorization")).toBe(basic(vmPassword));
    expect(request!.headers.get("x-preview")).toBe(previewHeader);
    expect(request!.headers.get("cookie")).toBeNull();
    await expectNoSecrets(response);
  });

  test("answers a worktree's branch from git on the VM, its pull request, base and dev servers, waking no VM, and notes the branch", async () => {
    const { gateway, calls, store, pullRequests } = setup();
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", name: "ab12cd34", branch: "opencode/ab12cd34", base: "main" });
    const ask = async (path: string, password = projectPassword) => {
      const response = await send(gateway, path, { headers: { authorization: basic(password) } });
      return response.status === 200 ? await response.json() : response.status;
    };
    const status = "/opencode/p1/w/vm1/ab12cd34/vmbridge/status";
    expect(await ask(status)).toEqual({
      branch: "fix/login",
      pullRequest: { number: 7, url: "https://github.com/acme/p1/pull/7", state: "open", checks: "failing", review: "approved" },
      vm: "ready",
      sync: { base: "main", ahead: 2, behind: 1 },
      ports: [5173],
    });
    expect(store.openCodeWorktrees("p1")[0]!.branch).toBe("fix/login");
    calls.branch = "HEAD";
    expect(await ask(status)).toMatchObject({ branch: "HEAD", pullRequest: null });
    expect(await ask(status, "other-pass")).toBe(401);
    expect(await ask("/opencode/p1/vmbridge/status")).toBe(404);
    expect(pullRequests).toEqual([{ repository: "acme/p1", branch: "fix/login" }]);
    expect(calls.wake).toBe(0);
    expect(asked).toEqual([]);
  });

  test("answers the branch VM Bridge noted while the worktree's VM sleeps", async () => {
    const { gateway, calls, store } = setup({ awake: false });
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", name: "ab12cd34", branch: "opencode/ab12cd34", base: "main" });
    const response = await send(gateway, "/opencode/p1/w/vm1/ab12cd34/vmbridge/status", { headers: { authorization: basic(projectPassword) } });
    expect(await response.json()).toEqual({ branch: "opencode/ab12cd34", pullRequest: null, vm: "sleeping", sync: null, ports: [] });
    expect(calls.wake).toBe(0);
  });

  test("a status request naming the VM state the sidebar shows answers as soon as that state changes", async () => {
    const { gateway, store, fleet } = setup({ awake: false });
    const ask = (shown: string) =>
      send(gateway, `/opencode/p1/w/vm1/ab12cd34/vmbridge/status?vm=${shown}`, { headers: { authorization: basic(projectPassword) } }).then(
        async (response) => ((await response.json()) as { vm: string }).vm,
      );
    // A state other than the one shown answers at once.
    expect(await ask("ready")).toBe("sleeping");

    let answered: string | undefined;
    const held = ask("sleeping").then((vm) => (answered = vm));
    await Bun.sleep(50);
    fleet.emit("changed");
    await Bun.sleep(50);
    expect(answered).toBeUndefined();
    store.updateVm("vm1", { state: "starting" });
    fleet.emit("changed");
    expect(await held).toBe("starting");
  });

  test("relays a dev server's port with the preview's credentials, passing its own cookies both ways", async () => {
    const { gateway } = setup();
    const response = await send(gateway, `/opencode/p1/w/vm1/ab12cd34/vmbridge/port/5173/src/main.ts?v=1&auth_token=${btoa(`opencode:${projectPassword}`)}`, {
      headers: { ...sidebar, authorization: "Bearer app-token", cookie: "theme=dark; vmb_opencode=session; vmbridge_session=dashboard" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBe(`session=${vmPassword}`);
    // The sidebar serves it at the dev server's own address, where it runs as it would without VM Bridge.
    expect(response.headers.has("content-security-policy")).toBe(false);
    const [request] = asked;
    expect(request!.path).toBe(`/src/main.ts?v=1&preview_token=${previewToken}`);
    expect(request!.headers.get("x-preview")).toBe(previewHeader);
    expect(request!.headers.get("cookie")).toBe("theme=dark");
    expect(request!.headers.get("authorization")).toBe("Bearer app-token");
    expect(request!.headers.has("x-vmbridge-sidebar")).toBe(false);
    await send(gateway, "/opencode/p1/w/vm1/ab12cd34/vmbridge/port/5173/", { headers: { ...sidebar, authorization: basic(projectPassword) } });
    expect(asked[1]!.headers.get("authorization")).toBeNull();

    expect((await send(gateway, "/opencode/p1/w/vm1/ab12cd34/vmbridge/port/5173", { headers: sidebar })).status).toBe(401);
    expect((await send(gateway, "/opencode/p1/vmbridge/port/5173/", { headers: { ...sidebar, authorization: basic(projectPassword) } })).status).toBe(404);
    expect(asked).toHaveLength(2);
  });

  test("a dev server opens in a browser only through the sidebar or at its project's own address", async () => {
    const { gateway } = setup();
    const path = "/opencode/p1/w/vm1/ab12cd34/vmbridge/port/5173/";
    const headers = { authorization: basic(projectPassword), accept: "text/html" };
    for (const method of ["GET", "OPTIONS"]) {
      const refused = await send(gateway, path, { method, headers: { ...headers, "access-control-request-headers": "x-vmbridge-sidebar" } });
      expect(refused.status).toBe(403);
      expect(refused.headers.has("access-control-allow-origin")).toBe(false);
    }
    expect(asked).toEqual([]);
    const own = await gateway.fetch(new Request(`http://${projectLabel("p1")}.localhost:3774${path}`, { headers }), noUpgrade);
    expect(own?.status).toBe(200);
    expect(asked).toHaveLength(1);
  });

  test("a VM's answers on the dashboard's address open apart from it, and set nothing for it", async () => {
    const { gateway, fleet, store } = setup();
    store.setCheckout("p1", "vm1", "/workspace/p1");
    const running = await fleet.opencode("vm1");
    fleet.readyOpenCode = () => running;
    const headers = { authorization: basic(projectPassword) };
    const isolated = (response: Response) => {
      expect(response.headers.get("content-security-policy")).toContain("sandbox");
      expect(response.headers.get("content-security-policy")).not.toContain("allow-same-origin");
      for (const name of ["set-cookie", ...Object.keys(addressHeaders)]) expect({ name, set: response.headers.has(name) }).toEqual({ name, set: false });
    };
    for (const path of ["/api/page", "/opencode/p1/api/page", "/api/info", "/api/session"]) isolated(await send(gateway, path, { headers }));
    isolated((await gateway.repeat(new Request("http://bridge.test/api/page", { headers })))!);
    upstreamStatus = 500;
    isolated(await send(gateway, "/api/page", { headers }));
    upstreamStatus = 200;
    // A file's link holds a ticket, so it opens without a password.
    await send(gateway, "/opencode/p1/api/experimental/machine/file/ticket", { method: "POST", headers });
    const file = await send(gateway, "/api/experimental/machine/file/read?ticket=file-ticket");
    expect(file.status).toBe(200);
    isolated(file);

    const own = await gateway.fetch(new Request(`http://${projectLabel("p1")}.localhost:3774/api/page`, { headers }), noUpgrade);
    expect(own?.headers.has("content-security-policy")).toBe(false);
  });

  test("the dashboard's address never asks the VM for OpenCode's web app, and names the project's own address instead", async () => {
    const { gateway } = setup();
    const html = { accept: "text/html", authorization: basic(projectPassword) };
    const open = (url: string, from = gateway) => from.fetch(new Request(url, { headers: html }), noUpgrade) as Promise<Response>;
    const label = projectLabel("p1");
    for (const [url, own] of [
      ["http://localhost:3774/opencode/p1", `http://${label}.localhost:3774/opencode/p1`],
      ["http://127.0.0.1:3774/opencode/p1/w/vm1/ab12cd34?auth_token=x", `http://${label}.localhost:3774/opencode/p1/w/vm1/ab12cd34"`],
    ] as const) {
      const page = await open(url);
      expect(page.status).toBe(403);
      expect(await page.text()).toContain(`href="${own}`);
    }
    expect(await (await open("https://bridge.test/opencode/p1", setup({ domain: "oc.example" }).gateway)).text()).toContain(`href="https://${label}.oc.example/opencode/p1"`);
    const without = await (await open("https://bridge.test/opencode/p1")).text();
    expect(without).toContain("VMBRIDGE_OPENCODE_DOMAIN");
    expect(without).not.toContain(label);
    // The app's files, asked for by a page left open from before.
    for (const path of ["/opencode/p1/assets/app.js", "/opencode/p1/registerSW.js"]) {
      expect((await send(gateway, path, { headers: { authorization: basic(projectPassword) } })).status).toBe(404);
    }
    expect(asked).toEqual([]);
  });

  test("answers a dev server's port on a sleeping VM without waking it", async () => {
    const { gateway, calls } = setup({ awake: false });
    const response = await send(gateway, "/opencode/p1/w/vm1/ab12cd34/vmbridge/port/5173/", { headers: { ...sidebar, authorization: basic(projectPassword) } });
    expect(response.status).toBe(503);
    expect(calls.wake).toBe(0);
    expect(asked).toEqual([]);
  });

  test("finds the project by its password for requests at the root, as `opencode api` sends them", async () => {
    const { gateway, calls } = setup();
    const response = await send(gateway, "/api/session", { headers: { authorization: basic(projectPassword) } });
    expect(response.status).toBe(200);
    expect(calls.place).toEqual(["p1"]);
    expect(asked[0]!.path).toStartWith("/api/session?");
    expect(matchOpenCodeRequest(new Request("http://bridge.test/api/session"))).toBeNull();
  });

  test("root credentials and dedicated hosts follow password rotation, deletion and project creation", async () => {
    const domain = "bücher.example";
    expect(projectHost("p1", domain)).toEndWith(".xn--bcher-kva.example");
    const { gateway, store } = setup({ domain });
    const check = async (password: string, project?: string) => {
      const host = project ? projectHost(project, domain) : "bridge.test";
      const response = await gateway.fetch(new Request(`https://${host}/api/info`, { headers: { authorization: basic(password) } }), noUpgrade);
      return response?.status;
    };
    expect(await check(projectPassword)).toBe(200);
    expect(await check(projectPassword, "p1")).toBe(200);
    store.setOpenCodePassword("p1", "new-password");
    expect(await check(projectPassword)).toBe(401);
    expect(await check("new-password")).toBe(200);
    store.deleteProject("p1");
    expect(await check("new-password")).toBe(401);
    expect(await check("new-password", "p1")).toBe(404);
    store.insertProject({ id: "new", url: "https://github.com/acme/new.git", branch: null, title: "new", createdAt: 1 });
    store.addProjectVm("new", "vm1");
    store.setOpenCodePassword("new", "created");
    expect(await check("created", "new")).toBe(200);
    expect(await check("created")).toBe(200);
  });

  test("unreadable credentials fail closed without disabling other projects", async () => {
    const { store, gateway } = setup();
    store.db.run("UPDATE projects SET opencode_password = ? WHERE id = ?", "v1:corrupt", "p2");
    expect((await send(gateway, "/api/info", { headers: { authorization: basic(projectPassword) } })).status).toBe(200);
    expect((await send(gateway, "/api/info", { headers: { authorization: basic("other-pass") } })).status).toBe(401);
  });

  test("invalid dedicated domains fall back to shared project URLs", () => {
    for (const domain of ["*.oc.example.com", "bad..example", "-bad.example", "oc.example:444", "oc.example/foo", "a".repeat(64) + ".test"]) {
      expect(setup({ domain }).gateway.domain).toBeUndefined();
    }
    expect(setup({ domain: "Bücher.Example." }).gateway.domain).toBe("xn--bcher-kva.example");
  });

  test("an OpenCode cookie from before claims nothing on the dashboard's address", () => {
    const session = new Request("https://bridge.test/api/auth/session", { headers: { cookie: "vmb_opencode=stale" } });
    for (const path of ["/", "/assets/app.js", "/registerSW.js", "/api/auth/session", "/api/session"]) {
      expect(matchOpenCodeRequest(new Request("https://bridge.test" + path, { headers: session.headers }))).toBeNull();
    }
    const host = projectHost("p1", "oc.example");
    expect(matchOpenCodeRequest(new Request(`https://${host}/api/auth/session`, { headers: session.headers }), "oc.example")).not.toBeNull();
  });

  test("a shared Worker under the OpenCode domain keeps dashboard routes", () => {
    for (const host of ["dashboard.oc.example", "oc-test.oc.example", "nested." + projectHost("p1", "oc.example")]) {
      expect(matchOpenCodeRequest(new Request(`https://${host}/dashboard`), "oc.example")).toBeNull();
    }
  });

  test("the T3 browser keeps its root preflights", () => {
    for (const path of ["/api/auth/session", "/api/auth/websocket-ticket/rpc"]) {
      const request = new Request("https://bridge.test" + path, {
        method: "OPTIONS",
        headers: { origin: "https://app.t3.codes", "access-control-request-method": "POST" },
      });
      expect(matchOpenCodeRequest(request)).toBeNull();
    }
  });

  test("cached credentials still check the requested project and password rotation", async () => {
    const { gateway, store } = setup();
    const token = issueSession(projectPassword, "p1", null, null);
    const check = async (path: string, secret: string) => (await send(gateway, path, { headers: { authorization: basic(secret) } })).status;
    for (const secret of [projectPassword, token]) {
      expect(await check("/opencode/p1/api/info", secret)).toBe(200);
      expect(await check("/opencode/p2/api/info", secret)).toBe(401);
    }
    expect(await check("/api/info", token)).toBe(200);
    store.setOpenCodePassword("p1", "new-password");
    expect(await check("/api/info", token)).toBe(401);
    expect(await check("/opencode/p1/api/info", projectPassword)).toBe(401);
    expect(asked).toHaveLength(3);
  });

  test("a keep-alive peer reuses a grant across paths but cannot lend it to another request", async () => {
    const { gateway, store } = setup();
    const lookup = spyOn(store, "openCodeProjectByFingerprint");
    const listener = { requestIP: () => ({ address: "127.0.0.1", port: 31241 }) };
    const read = async (path: string, password?: string) => {
      const request = new Request("http://bridge.test" + path, { headers: password ? { authorization: basic(password) } : {} });
      return (await gateway.fetch(request, noUpgrade, undefined, listener))?.status;
    };
    expect(await read("/api/info", projectPassword)).toBe(200);
    expect(await read("/api/location", projectPassword)).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await read("/api/info")).toBe(401);
    expect(await read("/api/info", "wrong")).toBe(401);
    expect(await read("/opencode/p2/api/info", projectPassword)).toBe(401);
    expect(await read("/api/info", "other-pass")).toBe(200);
    store.setOpenCodePassword("p2", "replacement");
    expect(await read("/api/info", "other-pass")).toBe(401);
    expect(await read("/api/info", "replacement")).toBe(200);
  });

  test("a reused HTTP connection rechecks access after rotation and never lends it to another origin", async () => {
    const { gateway, store, fleet } = setup();
    const running = await fleet.opencode("vm1");
    fleet.readyOpenCode = () => running;
    const ports = new Set<number>();
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request, server) {
        ports.add(server.requestIP(request)!.port);
        return (await (gateway.repeat(request) ?? gateway.fetch(request, noUpgrade, undefined, server)))!;
      },
    });
    const check = async (credential: string, origin?: string) => {
      const headers = { authorization: basic(credential), ...(origin ? { origin } : {}) };
      const response = await fetch(new URL("/api/info", listener.url), { headers });
      await response.text();
      return response.status;
    };
    try {
      expect(await check(projectPassword)).toBe(200);
      expect(await check(projectPassword)).toBe(200);
      expect(await check(projectPassword, "https://elsewhere.test")).toBe(403);
      store.setOpenCodePassword("p1", "changed");
      expect(await check(projectPassword)).toBe(401);
      expect(await check("changed")).toBe(200);
      expect(ports.size).toBe(1);
      expect(asked).toHaveLength(3);
    } finally {
      await listener.stop(true);
    }
  });

  test("only matching location reads overlap, and a later read reaches OpenCode again", async () => {
    const { gateway, store, fleet } = setup();
    store.addProjectVm("p2", "vm1");
    for (const id of ["p1", "p2"]) store.setCheckout(id, "vm1", "/workspace/" + id);
    const server = await fleet.opencode("vm1");
    fleet.readyOpenCode = () => server;
    const read = (password: string) => send(gateway, "/api/location", { headers: { authorization: basic(password) } });
    const responses = await Promise.all([read(projectPassword), read(projectPassword), read("other-pass")]);
    expect(asked).toHaveLength(2);
    expect(asked.map((r) => new URL(r.path, "http://vm").searchParams.get("location[directory]")).sort()).toEqual(["/workspace/p1", "/workspace/p2"]);
    for (const response of responses) {
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(await response.json()).toEqual({ path: "/api/location" });
    }
    await read(projectPassword);
    expect(asked).toHaveLength(3);
  });

  test("a VM prepared by another client reattaches waiting subscribers before the next heartbeat", async () => {
    const { gateway, fleet } = setup({ awake: false });
    const response = await send(gateway, "/api/event?hold", { headers: { authorization: basic(projectPassword) } });
    const reader = response.body!.getReader();
    const read = readThrough(reader);
    try {
      expect(await read("\n\n")).toContain("server.connected");
      expect(asked).toHaveLength(0);
      await fleet.machine("vm1");
      const server = await fleet.opencode("vm1");
      fleet.readyOpenCode = () => server;
      fleet.emit("prepared", "vm1");
      expect(await Promise.race([read("\n\n"), Bun.sleep(500).then(() => "")])).toContain("evt_2");
    } finally {
      await reader.cancel();
    }
  });

  test("a private space subscription splits from a shared event stream before the POST", async () => {
    const feeds = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    const welcomed = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const expiring = Promise.withResolvers<void>();
    const frame = (type: string, stream: string) => new TextEncoder().encode("data: " + JSON.stringify({ type, data: { stream } }) + "\n\n");
    const source = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method === "POST") {
          const { stream } = (await request.json()) as { stream: string };
          feeds.get(stream)?.enqueue(frame("private", stream));
          return Response.json({ stream });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const name = "source-" + feeds.size;
              feeds.set(name, controller);
              if (name === "source-2") {
                request.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
                pending.resolve();
                return;
              }
              controller.enqueue(frame("server.connected", name));
              if (name === "source-1") welcomed.resolve();
              if (name === "source-3") expiring.resolve();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const { gateway } = setup({ port: source.port });
    const headers = { authorization: basic(projectPassword) };
    const listen = async () => {
      const response = await send(gateway, "/api/event", { headers });
      const reader = response.body!.getReader();
      const read = readThrough(reader);
      const hello = JSON.parse((await read("\n\n")).slice(6)) as { data: { stream: string } };
      return { reader, read, stream: hello.data.stream };
    };
    try {
      const first = await listen();
      const second = await listen();
      expect(second.stream).not.toBe(first.stream);
      expect(feeds.size).toBe(1);
      const shared = feeds.get("source-0")!;
      shared.enqueue(new TextEncoder().encode("data: "));
      expect(await first.read(": ")).toBe("data: ");
      const subscribing = send(gateway, "/api/experimental/space/subscribe", {
        method: "POST",
        headers,
        body: JSON.stringify({ stream: first.stream, spaces: [{ space: "one" }] }),
      });
      await welcomed.promise;
      await Bun.sleep(25);
      shared.enqueue(new TextEncoder().encode('{"type":"public"}\n\n'));
      expect(await first.read("\n\n")).toContain("public");
      expect(await second.read("\n\n")).toContain("public");
      const reply = await subscribing;
      expect(await reply.json()).toEqual({ stream: "source-1" });
      expect(await first.read("\n\n")).toContain("private");
      await first.reader.cancel();
      feeds.get("source-0")!.enqueue(frame("public", "source-0"));
      expect(await second.read("\n\n")).toContain("public");
      const third = await listen();
      const subscribe = (signal: AbortSignal) =>
        send(gateway, "/api/experimental/space/subscribe", {
          method: "POST",
          signal,
          headers,
          body: JSON.stringify({ stream: third.stream, spaces: [{ space: "two" }] }),
        });
      const one = new AbortController();
      const two = new AbortController();
      const separating = subscribe(one.signal);
      const concurrent = subscribe(two.signal);
      await pending.promise;
      one.abort();
      expect((await separating).status).toBe(499);
      two.abort();
      expect(await Promise.race([aborted.promise.then(() => true), Bun.sleep(500).then(() => false)])).toBe(true);
      expect((await concurrent).status).toBe(499);
      expect(feeds.size).toBe(3);

      // The stream uses the project password, but the POST may expire while waiting for a frame boundary.
      shared.enqueue(new TextEncoder().encode("data: "));
      expect(await third.read(": ")).toBe("data: ");
      const now = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(now - sessionSeconds * 1000 + 100);
      try {
        const session = issueSession(projectPassword, "p1", null, null);
        clock.mockReturnValue(now);
        const post = send(gateway, "/api/experimental/space/subscribe", {
          method: "POST",
          headers: { authorization: basic(session) },
          body: JSON.stringify({ stream: third.stream, spaces: [{ space: "three" }] }),
        });
        expect(await Promise.race([expiring.promise.then(() => true), Bun.sleep(1000)])).toBe(true);
        clock.mockReturnValue(now + 101);
        expect(await Promise.race([post.then((response) => response.status), Bun.sleep(1000)])).toBe(401);
      } finally {
        clock.mockRestore();
      }
      shared.enqueue(new TextEncoder().encode('{"type":"still-shared"}\n\n'));
      expect(await third.read("\n\n")).toContain("still-shared");
      await third.reader.cancel();
      await second.reader.cancel();
    } finally {
      gateway.disconnect("p1");
      source.stop(true);
    }
  });

  test("only simultaneous, matching VM info probes share work and each client gets its own project URL", async () => {
    const { gateway, store, fleet } = setup();
    store.addProjectVm("p2", "vm1");
    for (const id of ["p1", "p2"]) store.setCheckout(id, "vm1", "/workspace/" + id);
    const running = await fleet.opencode("vm1");
    fleet.readyOpenCode = () => running;
    const info = (password: string, accept = "application/json") => {
      const request = new Request("http://bridge.test/api/info", { headers: { authorization: basic(password), accept } });
      return gateway.repeat(request) ?? gateway.fetch(request, noUpgrade);
    };
    const [a, b, different, denied] = await Promise.all([info(projectPassword), info("other-pass"), info("other-pass", "*/*"), info("wrong")]);
    expect(asked).toHaveLength(2);
    expect(await a!.json()).toMatchObject({ urls: ["http://bridge.test/opencode/p1"] });
    expect(await b!.json()).toMatchObject({ urls: ["http://bridge.test/opencode/p2"] });
    expect(different?.status).toBe(200);
    expect(denied?.status).toBe(401);
    const first = info(projectPassword);
    const second = info("other-pass");
    store.setOpenCodePassword("p2", null);
    expect((await second)?.status).toBe(401);
    expect((await first)?.status).toBe(200);
    expect(asked).toHaveLength(3);
  });

  test("a prepared GET reuses only its route and headers, never its response or another credential", async () => {
    const { gateway, store, fleet, traffic } = setup();
    store.setCheckout("p1", "vm1", "/workspace/first");
    const running = await fleet.opencode("vm1");
    fleet.readyOpenCode = () => running;
    const read = async (secret = projectPassword, extra: Record<string, string> = {}) => {
      const request = new Request("http://bridge.test/api/location", { headers: { authorization: basic(secret), ...extra } });
      const response = await (gateway.repeat(request) ?? gateway.fetch(request, noUpgrade));
      await response?.text();
      return response?.status;
    };
    expect(await read()).toBe(200);
    expect(await read()).toBe(200);
    expect(asked).toHaveLength(2);
    expect(traffic.recent).toHaveLength(1);
    upstreamStatus = 404;
    expect(await read()).toBe(404);
    expect(traffic.recent.at(-1)?.status).toBe("error");
    upstreamStatus = 200;
    expect(await read("wrong")).toBe(401);
    expect(await read(projectPassword, { origin: "https://elsewhere.test" })).toBe(403);
    expect(asked).toHaveLength(3);
    expect(await read(projectPassword, { accept: "application/json" })).toBe(200);
    expect(asked.at(-1)?.headers.get("accept")).toBe("application/json");
    store.setCheckout("p1", "vm1", "/workspace/second");
    expect(await read()).toBe(200);
    expect(new URL(asked.at(-1)!.path, "http://vm").searchParams.get("location[directory]")).toBe("/workspace/second");
    store.setOpenCodePassword("p1", "new");
    expect(await read()).toBe(401);
    expect(asked).toHaveLength(5);
  });

  test("a ready checkout skips project placement and coalesces activity writes across requests", async () => {
    const { gateway, calls, store } = setup();
    store.setCheckout("p1", "vm1", "/workspace/app");
    const headers = { authorization: basic(projectPassword) };
    for (const path of ["/api/location", "/opencode/p1/api/info", "/api/session"]) {
      expect((await send(gateway, path, { headers })).status).toBe(200);
    }
    expect(calls.place).toEqual([]);
    expect(calls.touched).toBe(1);
    expect(asked).toHaveLength(3);
  });

  test("refuses paths that would leave the one it checked, and pairing", async () => {
    const { gateway } = setup();
    for (const path of ["/opencode/p1//evil.test/x", "/opencode/p1/\\evil.test/x", "/opencode/p1/api/pair", "/opencode/p1/auth/connect"]) {
      const response = await send(gateway, path, { headers: { authorization: basic(projectPassword) } });
      expect(response.status).toBe(404);
    }
    expect(asked).toEqual([]);
  });

  test("a pairing code trades once for a session, at that project's address only", async () => {
    const { gateway } = setup();
    const { code } = gateway.pairingCode("p1");
    expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
    expect((await send(gateway, `/opencode/p2/auth/connect/${code}`)).status).toBe(401);
    const response = await send(gateway, `/opencode/p1/auth/connect/${code}`, { headers: { origin: "https://app.opencode.ai" } });
    expect(response.headers.get("access-control-allow-origin")).toBe("https://app.opencode.ai");
    expect(await response.json()).toMatchObject({ token: expect.stringMatching(/^vmb1[.]/) });
    // OpenCode's clients read a 401 as an expired link.
    expect((await send(gateway, `/opencode/p1/auth/connect/${code}`)).status).toBe(401);
    expect((await send(gateway, "/opencode/p1/auth/connect/made-up")).status).toBe(401);
    expect(asked).toEqual([]);
  });

  test("at the root, as OpenCode's phone app asks, the code names the project and its password then routes requests", async () => {
    const { gateway } = setup();
    expect(matchOpenCodeRequest(new Request("http://bridge.test/auth/connect/abc"))).not.toBeNull();
    const { code } = gateway.pairingCode("p1");
    const { token } = (await (await send(gateway, `/auth/connect/${code}`)).json()) as { token: string };
    expect(token).not.toBe(projectPassword);
    expect((await send(gateway, `/auth/connect/${code}`)).status).toBe(401);
    const response = await send(gateway, "/api/info", { headers: { authorization: basic(token) } });
    expect(response.status).toBe(200);
    expect(asked[0]!.path).toBe(`/api/info?preview_token=${previewToken}`);
  });

  test("a new password ends the pairing codes made before it", async () => {
    const { gateway } = setup();
    const { code } = gateway.pairingCode("p1");
    gateway.disconnect("p1");
    expect((await send(gateway, `/opencode/p1/auth/connect/${code}`)).status).toBe(401);
  });

  test("only the pending health check uses the wake probe, with the project address", async () => {
    const { gateway, fleet } = setup({ awake: false });
    const running = new OpenCodeServer("vm1", { url: `http://127.0.0.1:${vm.port}/?probe` }, vmPassword, openSocket);
    let resumed = false;
    fleet.opencode = async () => {
      if (!resumed) resumed = await running.answers();
      return running;
    };
    const info = () => send(gateway, "/opencode/p1/api/info", { headers: { authorization: basic(projectPassword) } });
    expect(await (await info()).json()).toMatchObject({ pid: 123, urls: ["http://bridge.test/opencode/p1"] });
    expect(asked).toHaveLength(1);
    expect((await info()).status).toBe(200);
    expect(asked).toHaveLength(2);
  });

  test("holds a request while the VM wakes", async () => {
    const { gateway, calls } = setup({ awake: false, wakeMs: 100 });
    const response = await send(gateway, "/opencode/p1/api/session", { headers: { authorization: basic(projectPassword) } });
    expect(response.status).toBe(200);
    expect(calls.wake).toBe(1);
  });

  test("a request that waited while the password changed is refused, as the change ended only open connections", async () => {
    const { gateway, store } = setup({ awake: false, wakeMs: 100 });
    const waiting = send(gateway, "/opencode/p1/api/session", { headers: { authorization: basic(projectPassword) } });
    await Bun.sleep(20);
    store.setOpenCodePassword("p1", "renewed-pass");
    gateway.disconnect("p1");
    expect((await waiting).status).toBe(401);
    expect(asked).toEqual([]);
  });

  test("typing in a worktree's prompt starts waking its sleeping VM and OpenCode, answering without waiting for either", async () => {
    const { gateway, calls, store } = setup({ awake: false, wakeMs: 300 });
    store.setCheckout("p1", "vm1", "/workspace/app");
    const started = performance.now();
    const response = await send(gateway, "/opencode/p1/w/vm1/ab12cd34/vmbridge/wake", { method: "POST", headers: { authorization: basic(projectPassword) } });
    expect(response.status).toBe(202);
    expect(performance.now() - started).toBeLessThan(150);
    expect(calls.wake).toBe(1);
    await Bun.sleep(350);
    expect(calls.starts).toBe(1);
    expect(asked).toEqual([]);
  });

  test("typing on an awake VM counts as activity and wakes nothing", async () => {
    const { gateway, calls, store } = setup();
    store.setCheckout("p1", "vm1", "/workspace/app");
    const response = await send(gateway, "/opencode/p1/w/vm1/ab12cd34/vmbridge/wake", { method: "POST", headers: { authorization: basic(projectPassword) } });
    expect(response.status).toBe(202);
    expect(calls.touched).toBe(1);
    expect(calls.wake).toBe(0);
    expect(asked).toEqual([]);
  });

  test("a wake needs the project's password, a POST, and a worktree on one of the project's VMs", async () => {
    const { gateway, calls, store } = setup({ awake: false });
    store.setCheckout("p1", "vm1", "/workspace/app");
    store.insertVm({ id: "vm2", provider: "instabox", name: "vm2", size: "4x8", state: "sleeping", createdAt: 0 });
    const wake = async (path: string, init: RequestInit = { method: "POST", headers: { authorization: basic(projectPassword) } }) =>
      (await send(gateway, path, init)).status;
    expect(await wake("/opencode/p1/w/vm1/ab12cd34/vmbridge/wake", { method: "POST", headers: { authorization: basic("other-pass") } })).toBe(401);
    expect(await wake("/opencode/p1/w/vm1/ab12cd34/vmbridge/wake", { headers: { authorization: basic(projectPassword) } })).toBe(404);
    expect(await wake("/opencode/p1/w/vm2/ab12cd34/vmbridge/wake")).toBe(404);
    expect(await wake("/opencode/p1/vmbridge/wake")).toBe(404);
    expect(calls.wake).toBe(0);
    expect(asked).toEqual([]);
  });

  test("asks the client to try again when waking takes too long", async () => {
    const { gateway } = setup({ awake: false, wakeMs: 500, wakeWaitMs: 50 });
    const response = await send(gateway, "/opencode/p1/api/session", { headers: { authorization: basic(projectPassword) } });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("10");
    expect(asked).toEqual([]);
  });

  test("answers OpenCode's health check itself while the VM wakes, so the client does not give up", async () => {
    const { gateway, calls } = setup({ awake: false, wakeMs: 300, wakeWaitMs: 50 });
    const auth = { headers: { authorization: basic(projectPassword) } };
    const response = await send(gateway, "/opencode/p1/api/info", auth);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { version: string }).version).toStartWith("2.");
    expect(asked).toEqual([]);
    // The wake goes on.
    expect(calls.wake).toBe(1);
  });

  test("a worktree address goes to its VM, and OpenCode's question for the server's folder gets the worktree", async () => {
    const { gateway, store } = setup();
    store.setCheckout("p1", "vm1", "/workspace/app");
    const auth = { headers: { authorization: basic(projectPassword) } };
    expect((await send(gateway, "/opencode/p1/w/vm1/ab12cd34/api/location", auth)).status).toBe(200);
    expect(asked[0]!.path).toStartWith(`/api/location?${new URLSearchParams({ "location[directory]": "/workspace/.worktrees/app/ab12cd34" })}`);
    // A folder the client names goes through as it is, so the VM can say it has no such folder.
    await send(gateway, "/opencode/p1/w/vm1/ab12cd34/api/fs/list?location%5Bdirectory%5D=%2FUsers%2Fme", auth);
    expect(asked[1]!.path).toStartWith("/api/fs/list?location%5Bdirectory%5D=%2FUsers%2Fme");
  });

  test("a prompt in a worktree makes its session the one to open again, and uses come first in the list", async () => {
    const { gateway, store } = setup();
    store.setCheckout("p1", "vm1", "/workspace/app");
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", name: "ab12cd34", branch: "opencode/ab12cd34", base: "main" });
    await Bun.sleep(2);
    store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", name: "ef56ab78", branch: "opencode/ef56ab78", base: "main" });
    expect(store.openCodeWorktrees("p1").map((row) => row.name)).toEqual(["ef56ab78", "ab12cd34"]);

    await Bun.sleep(2);
    const prompt = { parts: [{ type: "text", text: "  Fix the login\n redirect  " }] };
    const response = await send(gateway, "/opencode/p1/w/vm1/ab12cd34/api/session/ses_1/prompt", {
      method: "POST",
      headers: { authorization: basic(projectPassword), "content-type": "application/json" },
      body: JSON.stringify(prompt),
    });
    expect(response.status).toBe(200);
    // The body still reaches the VM whole.
    expect(asked[0]!.path).toStartWith("/api/session/ses_1/prompt");
    await Bun.sleep(5);
    const [first] = store.openCodeWorktrees("p1");
    expect(first).toMatchObject({ name: "ab12cd34", sessionId: "ses_1", lastPrompt: "Fix the login redirect" });
  });

  test("a worktree address names only the project's own VMs and plain worktree names", async () => {
    const { gateway, store } = setup();
    store.setCheckout("p1", "vm1", "/workspace/app");
    const auth = { headers: { authorization: basic(projectPassword) } };
    expect((await send(gateway, "/opencode/p1/w/vm2/ab12cd34/api/info", auth)).status).toBe(404);
    expect((await send(gateway, "/opencode/p1/w/vm1/..%2Fetc/api/info", auth)).status).toBe(404);
    expect(asked).toEqual([]);
  });

  test("an event stream connects at once to a sleeping VM's project without waking it", async () => {
    const { gateway, calls } = setup({ awake: false });
    const controller = new AbortController();
    const response = await send(gateway, "/opencode/p1/api/event", { headers: { authorization: basic(projectPassword) }, signal: controller.signal });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const first = await response.body!.getReader().read();
    expect(JSON.parse(new TextDecoder().decode(first.value).slice("data: ".length))).toMatchObject({ type: "server.connected", data: {} });
    expect(calls.place).toEqual([]);
    expect(calls.wake).toBe(0);
    expect(asked).toEqual([]);
    controller.abort();
  });

  test("an event stream stays open while its VM sleeps, and gets OpenCode's events before the prompt that wakes it", async () => {
    const { gateway, store, fleet } = setup({ awake: false });
    store.setCheckout("p1", "vm1", "/workspace/app");
    const auth = { authorization: basic(projectPassword) };
    const controller = new AbortController();
    const response = await send(gateway, "/opencode/p1/api/event?hold", { headers: auth, signal: controller.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    // A read still waiting when `readFor` stops gets the next chunk, so it is kept for the next call.
    let reading: ReturnType<typeof reader.read> | null = null;
    /** What the client got after `ms`, and whether its stream ended. */
    const readFor = async (ms: number) => {
      const until = Bun.sleep(ms).then(() => null);
      for (;;) {
        reading ??= reader.read();
        const next = await Promise.race([reading, until]);
        if (!next) return false;
        reading = null;
        if (next.done) return true;
        text += decoder.decode(next.value);
      }
    };
    const prompt = () => send(gateway, "/opencode/p1/api/session/ses_1/prompt", { method: "POST", headers: auth, body: JSON.stringify({ parts: [{ type: "text", text: "hi" }] }) });

    expect((await prompt()).status).toBe(200);
    expect(asked.map((entry) => entry.path.split("?")[0])).toEqual(["/api/event", "/api/session/ses_1/prompt"]);
    expect(await readFor(50)).toBe(false);
    // VM Bridge's own `server.connected` and none of OpenCode's, then OpenCode's toast and events.
    expect(text.match(/server\.connected/g)).toHaveLength(1);
    expect(text).toContain("tui.toast.show");
    expect(text).toContain('"id":"evt_2"');

    // Asleep: the client's stream stays open, and the next prompt joins it to OpenCode again before it is sent.
    asked = [];
    text = "";
    const replacement = new OpenCodeServer("vm1", preview(vm.port!), vmPassword, openSocket);
    fleet.readyOpenCode = () => replacement;
    fleet.emit("offline", "vm1");
    // The new server is ready immediately, before the old fetch can finish cancelling.
    expect((await prompt()).status).toBe(200);
    expect(asked.map((entry) => entry.path.split("?")[0])).toEqual(["/api/event", "/api/session/ses_1/prompt"]);
    expect(await readFor(50)).toBe(false);
    expect(text).toBe('data: {"id":"evt_2","type":"x","data":{}}\n\n');

    // A new password ends it.
    gateway.disconnect("p1");
    expect(await readFor(50)).toBe(true);
  });

  test("relays bytes after the handshake without waiting for an event boundary", async () => {
    const { gateway, fleet } = setup();
    const response = await send(gateway, "/opencode/p1/api/event?partial&hold", { headers: { authorization: basic(projectPassword) } });
    const reader = response.body!.getReader();
    const read = readThrough(reader);
    try {
      expect(await read("\n\n")).toContain("server.connected");
      const partial = 'data: {"id":"evt_2",';
      expect(await Promise.race([read(partial), Bun.sleep(500).then(() => null)])).toBe(partial);
      // A new handshake cannot follow a truncated JSON object on the same client stream.
      fleet.emit("offline", "vm1");
      expect((await reader.read()).done).toBe(true);
    } finally {
      await reader.cancel();
    }
  });

  test("an event stream whose OpenCode stops while the VM is awake ends, so the client loads again", async () => {
    const { gateway } = setup();
    const response = await send(gateway, "/opencode/p1/api/event", { headers: { authorization: basic(projectPassword) } });
    // The test VM's stream ends after two events.
    expect(await response.text()).toContain('"id":"evt_2"');
  });

  test("an event stream the client gave up on while OpenCode started keeps the server, so the client's next try connects", async () => {
    // As OpenCode's terminal app: a try that shows no event within 2 seconds (here 100 ms) is given up, and the next
    // starts a second later (here 200 ms). Starting OpenCode after a wake, or checking it after VM Bridge restarted,
    // takes longer than a try waits, so a client could connect only to a server started for an earlier try.
    const { gateway, calls } = setup({ startMs: 250 });
    const decoder = new TextDecoder();
    let connected = false;
    for (let attempt = 0; attempt < 8 && !connected; attempt++) {
      const signal = AbortSignal.timeout(100);
      const gaveUp = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null)));
      const answer = send(gateway, "/opencode/p1/api/event", { headers: { authorization: basic(projectPassword) }, signal });
      const first = await Promise.race([answer.then((response) => (response.ok ? response.body!.getReader().read() : null)), gaveUp]);
      connected = Boolean(first?.value && decoder.decode(first.value).includes("server."));
      if (!connected) await Bun.sleep(200);
    }
    expect(connected).toBe(true);
    expect(calls.starts).toBe(1);
    expect(calls.forgot).toBe(0);
  });

  test("an event stream gets a toast naming the VM, for the folder the app works in, between OpenCode's events", async () => {
    const { gateway, store } = setup();
    store.setCheckout("p1", "vm1", "/workspace/app");
    const auth = { headers: { authorization: basic(projectPassword) } };
    for (const [path, directory] of [
      ["/opencode/p1/api/event", "/workspace/app"],
      ["/opencode/p1/w/vm1/ab12cd34/api/event", "/workspace/.worktrees/app/ab12cd34"],
    ] as const) {
      const frames = (await (await send(gateway, path, auth)).text()).split("\n\n").filter(Boolean);
      expect(frames).toHaveLength(3);
      expect(JSON.parse(frames[0]!.slice("data: ".length))).toMatchObject({ type: "server.connected", data: {} });
      expect(frames[2]).toBe('data: {"id":"evt_2","type":"x","data":{}}');
      const toast = frames.findIndex((frame) => frame.includes("tui.toast.show"));
      expect(toast).toBe(1);
      const event = JSON.parse(frames[toast]!.slice("data: ".length));
      expect(event.id).toStartWith("evt_");
      expect(event.location).toEqual({ directory });
      expect(event.data).toMatchObject({ title: "VM Bridge", variant: "info" });
      expect(event.data.message).toStartWith("Running on vm1 (");
    }
  });

  test("the project checkout and a signed worktree survive absolute paths, without overriding explicit locations", async () => {
    const { gateway, store } = setup();
    store.setCheckout("p1", "vm1", "/workspace/second");
    const token = issueSession(projectPassword, "p1", { vmId: "vm1", name: "demo" }, null);
    const headers = { authorization: basic(token) };
    await send(gateway, "/api/location", { headers: { authorization: basic(projectPassword) } });
    await send(gateway, "/api/fs/list", { headers });
    await send(gateway, "/api/fs/list?location%5Bdirectory%5D=%2Fother", { headers });
    expect(asked.map(({ path }) => new URL(path, "http://vm").searchParams.get("location[directory]"))).toEqual([
      "/workspace/second",
      "/workspace/.worktrees/second/demo",
      "/other",
    ]);
    const created = await send(gateway, "/api/session", { method: "POST", headers, body: JSON.stringify({ title: "Test" }) });
    expect(await created.json()).toEqual({ title: "Test", location: { directory: "/workspace/.worktrees/second/demo" } });
    expect((await send(gateway, "/opencode/p1/w/vm1/other/api/info", { headers })).status).toBe(401);
    expect((await send(gateway, "/api/info", { headers: { authorization: basic(token + "x") } })).status).toBe(401);
  });

  test.each([
    ["on this machine", "http://localhost:3774", `http://${projectLabel("p1")}.localhost:3774`, ""],
    ["on a domain", "https://bridge.test", `https://${projectLabel("p1")}.oc.example`, "oc.example"],
  ])("a browser redeems a pairing link once at the project's own address, %s, and gets a revocable cookie there", async (_where, shared, own, domain) => {
    const { gateway, store } = setup({ domain });
    const open = (url: string, init: RequestInit = {}) => gateway.fetch(new Request(url, init), noUpgrade) as Promise<Response>;
    const pair = await open(shared + "/opencode/p1/api/pair", { method: "POST", headers: { authorization: basic(projectPassword) } });
    const { code, expires_in } = (await pair.json()) as { code: string; expires_in: number };
    expect(expires_in).toBe(300);
    const link = "/auth/connect/" + code;
    // The dashboard's address points there and leaves the code unused.
    const pointer = await open(shared + link, { headers: { accept: "text/html" } });
    expect(pointer.headers.has("set-cookie")).toBe(false);
    expect(await pointer.text()).toContain(`href="${own}${link}"`);
    const redirect = await open(own + link, { headers: { accept: "text/html" } });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/");
    const setCookie = redirect.headers.get("set-cookie")!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).not.toContain(projectPassword);
    const cookie = setCookie.split(";")[0]!;
    expect((await open(own + link)).status).toBe(401);
    for (const path of ["/", "/_assets/app.js", "/assets/Inter.ttf", "/api/info"]) {
      expect(matchOpenCodeRequest(new Request(own + path, { headers: { cookie } }), domain)).not.toBeNull();
      expect((await open(own + path, { headers: { cookie } })).status).toBe(200);
    }
    expect(asked.every(({ headers }) => !headers.has("cookie"))).toBe(true);
    // The app opens only at the root, so the project's path leads there, signed in or not.
    expect((await open(own + "/opencode/p1", { headers: { accept: "text/html" } })).status).toBe(401);
    expect((await open(own + "/opencode/p1", { headers: { cookie, accept: "text/html" } })).headers.get("location")).toBe("/");
    expect((await open(shared + "/opencode/p1/api/info", { headers: { cookie } })).status).toBe(401);
    expect((await open(own + "/api/info", { headers: { cookie, origin: "https://other.test" } })).status).toBe(403);
    expect((await open(own + "/api/info", { headers: { cookie, origin: "https://app.opencode.ai" } })).status).toBe(401);
    store.setOpenCodePassword("p1", "changed");
    expect((await open(own + "/api/info", { headers: { cookie } })).status).toBe(401);
  });

  test("a browser's session lasts 30 days from its last use, and a client that keeps its token has it longer", async () => {
    const { gateway } = setup();
    const own = `http://${projectLabel("p1")}.localhost:3774`;
    const day = 86_400_000;
    const signedIn = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(signedIn);
    const open = (path: string, headers: Record<string, string>) => gateway.fetch(new Request(own + path, { headers }), noUpgrade) as Promise<Response>;
    const at = async (days: number, cookie: string, path = "/api/info", headers = {}) => {
      clock.mockReturnValue(signedIn + days * day);
      const response = await open(path, { cookie, ...headers });
      const set = response.headers.get("set-cookie");
      if (set) expect(set).toContain(`Max-Age=${30 * 86_400}`);
      return { status: response.status, cookie: set?.split(";")[0] };
    };
    try {
      const redeem = (accept: string) => open("/auth/connect/" + gateway.pairingCode("p1").code, { accept });
      const first = (await redeem("text/html")).headers.get("set-cookie")!.split(";")[0]!;
      const { token } = (await (await redeem("application/json")).json()) as { token: string };
      expect(await at(0.9, first)).toEqual({ status: 200, cookie: undefined });
      // The app's own files are cached, so they never carry one.
      expect(await at(20, first, "/assets/Inter.ttf")).toEqual({ status: 200, cookie: undefined });
      const second = (await at(20, first)).cookie!;
      expect(second).toBeString();
      expect(second).not.toBe(first);
      // The one it replaced ends when it always would have.
      expect((await at(45, second)).status).toBe(200);
      expect((await at(31, first)).status).toBe(401);
      expect((await at(51, second)).status).toBe(401);
      expect((await open("/api/info", { authorization: basic(token) })).status).toBe(200);

      // A cookie from when they lasted 400 days gets the shorter time once used.
      clock.mockReturnValue(signedIn);
      const old = first.split("=")[0] + "=" + issueSession(projectPassword, "p1", null, null);
      const shorter = (await at(1, old, "/", { "sec-fetch-mode": "navigate" })).cookie!;
      expect((await at(32, shorter)).status).toBe(401);

      // What else a session says stays, such as the one worktree it is for.
      clock.mockReturnValue(signedIn);
      const renewed = renewedSession(projectPassword, issueSession(projectPassword, "p1", { vmId: "vm1", name: "ab12cd34" }, null))!;
      expect(JSON.parse(atob(renewed.split(".")[1]!))).toEqual({ projectId: "p1", worktree: { vmId: "vm1", name: "ab12cd34" }, clientId: null, expires: signedIn + 30 * day });
    } finally {
      clock.mockRestore();
    }
  });

  test("custom Basic usernames still work on project URLs without claiming shared root requests", async () => {
    const { gateway } = setup();
    const headers = { authorization: "Basic " + btoa("custom:" + projectPassword) };
    expect(matchOpenCodeRequest(new Request("http://bridge.test/api/info", { headers }))).toBeNull();
    const request = new Request("http://bridge.test/opencode/p1/api/info", { headers });
    const match = matchOpenCodeRequest(request);
    expect(match).not.toBeNull();
    expect((await gateway.fetch(request, noUpgrade, match!))?.status).toBe(200);
    expect((await send(gateway, "/opencode/p2/api/info", { headers })).status).toBe(401);
  });

  test("public shell requests keep the short lease without resetting the idle clock", async () => {
    const domain = "oc.example.com";
    const { gateway, fleet, calls } = setup({ domain });
    await fleet.opencode("vm1");
    const lease = spyOn(fleet, "lease");
    const origin = "https://" + projectHost("p1", domain);
    expect((await gateway.fetch(new Request(origin + "/"), noUpgrade))?.status).toBe(200);
    expect(lease).toHaveBeenCalledWith("vm1", { touch: false });
    expect(calls.touched).toBe(0);
    expect(asked[0]!.headers.has("authorization")).toBe(false);
    await send(gateway, "/api/info", { headers: { authorization: basic(projectPassword) } });
    expect(calls.touched).toBe(1);
  });

  test("a dedicated origin only accepts its own project and public origin checks happen before forwarding", async () => {
    const domain = "oc.example.com";
    const { gateway } = setup({ domain });
    const origin = "https://" + projectHost("p1", domain);
    const sendToHost = (password: string) =>
      gateway.fetch(new Request(origin + "/api/info", { headers: { origin, authorization: basic(password) } }), noUpgrade);
    expect((await sendToHost("other-pass"))?.status).toBe(401);
    const r = await sendToHost(projectPassword);
    expect(await r?.json()).toMatchObject({ urls: [origin] });
    expect(asked[0]!.headers.has("origin")).toBe(false);
    expect(matchOpenCodeRequest(new Request(origin + "/sw.js"), domain)).not.toBeNull();
    const options = new Request("http://bridge.test/api/info", {
      method: "OPTIONS",
      headers: { origin: "https://app.opencode.ai", "access-control-request-method": "GET" },
    });
    expect(matchOpenCodeRequest(options)).not.toBeNull();
    expect((await gateway.fetch(options, noUpgrade))?.status).toBe(204);
  });

  test("a held stream maps subscriptions to the real server and requests a resync after sleep", async () => {
    const { gateway, fleet } = setup({ awake: false });
    const headers = { authorization: basic(projectPassword) };
    const events = await send(gateway, "/api/event?hold", { headers });
    const reader = events.body!.getReader();
    const read = readThrough(reader);
    const frame = async () => JSON.parse((await read("\n\n")).slice(6)) as { type: string; data: { stream: string } };
    const first = await frame();
    expect(first.data.stream).toBeTruthy();
    const spaces = [{ space: "app", cursor: "start" }];
    const reply = await send(gateway, "/api/experimental/space/subscribe", {
      method: "POST",
      headers,
      body: JSON.stringify({ stream: first.data.stream, spaces }),
    });
    expect(await reply.json()).toEqual({ stream: "actual-stream", spaces });
    expect((await frame()).type).toBe("x");
    fleet.emit("offline", "vm1");
    await Bun.sleep(30);
    await send(gateway, "/api/info", { headers });
    expect(await frame()).toMatchObject({ type: "experimental.space.resync", data: { space: "app" } });
    await reader.cancel();
  });

  test("upstream ticket replies cap both expiry formats at the issuing session deadline", async () => {
    const { gateway } = setup();
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now - sessionSeconds * 1000 + 10_000);
    try {
      const session = issueSession(projectPassword, "p1", null, null);
      clock.mockReturnValue(now);
      const issue = (path: string, password = session) => send(gateway, path, { method: "POST", headers: { authorization: basic(password) } });
      const file = "/api/experimental/machine/file/ticket";
      expect(await (await issue(file)).json()).toMatchObject({ data: { expires: now + 10_000 } });
      const pty = await issue("/api/pty/1/connect-token");
      expect(pty.status).toBe(201);
      expect(await pty.json()).toEqual({ data: { ticket: "pty-ticket", expires_in: 10 }, extra: "kept" });
      clock.mockReturnValue(now + 10_000);
      expect((await send(gateway, "/api/experimental/machine/file/read?ticket=file-ticket")).status).toBe(401);
      expect(await (await issue(file, projectPassword)).json()).toMatchObject({ data: { expires: now + 70_000 } });
    } finally {
      clock.mockRestore();
    }
  });

  test("a machine file ticket routes repeated root range reads without substituting the VM password", async () => {
    const { gateway, calls } = setup();
    await send(gateway, "/opencode/p1/api/experimental/machine/file/ticket", { method: "POST", headers: { authorization: basic(projectPassword) } });
    const path = "/api/experimental/machine/file/read?ticket=file-ticket";
    for (const method of ["GET", "HEAD"]) {
      expect((await send(gateway, path, { method, headers: { range: "bytes=0-4" } })).status).toBe(200);
      expect(asked.at(-1)!.headers.has("authorization")).toBe(false);
      expect(asked.at(-1)!.headers.get("range")).toBe("bytes=0-4");
    }
    expect(calls.wake).toBe(1);
    upstreamStatus = 401;
    expect((await send(gateway, path)).status).toBe(401);
    expect(calls.forgot).toBe(0);
    gateway.disconnect("p1");
    expect((await send(gateway, path)).status).toBe(401);
  });

  test("an expiring session ends its open SSE and WebSocket without rotating the project password", async () => {
    const { gateway } = setup();
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now - sessionSeconds * 1000 + 100);
    const session = issueSession(projectPassword, "p1", null, null);
    clock.mockReturnValue(now);
    try {
      const closed = await openTestSocket(gateway, session);
      const reader = await openHeldEvents(gateway, session);
      clock.mockReturnValue(now + 101);
      const drained = (async () => {
        while (!(await reader.read()).done) continue;
      })();
      expect(await Promise.race([Promise.all([closed.promise, drained]).then(() => true), Bun.sleep(1000).then(() => false)])).toBe(true);
      expect((await send(gateway, "/api/info", { headers: { authorization: basic(projectPassword) } })).status).toBe(200);
    } finally {
      clock.mockRestore();
      gateway.disconnect("p1");
    }
  });

  test("rotating a password closes its paired socket and held stream within 500 ms, leaving other projects connected", async () => {
    const { store, gateway } = setup();
    store.addProjectVm("p2", "vm1");
    const session = issueSession(projectPassword, "p1", null, null);
    const one = await openTestSocket(gateway, session);
    const two = await openTestSocket(gateway, "other-pass");
    const reader = await openHeldEvents(gateway, projectPassword);
    const drained = (async () => {
      while (!(await reader.read()).done) continue;
    })();
    let otherClosed = false;
    void two.promise.then(() => (otherClosed = true));
    try {
      const until = Bun.sleep(500).then(() => false);
      store.setOpenCodePassword("p1", "replacement");
      expect(await Promise.race([Promise.all([one.promise, drained]).then(() => true), until])).toBe(true);
      expect(otherClosed).toBe(false);
      expect((await send(gateway, "/api/info", { headers: { authorization: basic(session) } })).status).toBe(401);
      store.removeVmFromProjects("vm1");
      expect(await Promise.race([two.promise.then(() => true), until])).toBe(true);
    } finally {
      await reader.cancel();
      gateway.disconnect("p1");
      gateway.disconnect("p2");
    }
  });

  test("removing a device ends its sessions, what it has open and the sessions made from them, and no one else's", async () => {
    const { store, gateway, clients } = setup();
    store.addProjectVm("p2", "vm1");
    const device = (name: string) => clients.authenticate(clients.exchange(clients.createLink(name).token)!)!.id;
    const removed = device("Old laptop");
    const session = issueSession(projectPassword, "p1", null, removed);
    const kept = issueSession(projectPassword, "p1", null, device("Laptop"));
    const status = async (password: string) => (await send(gateway, "/api/info", { headers: { authorization: basic(password) } })).status;
    const pair = async () => {
      const response = await send(gateway, "/api/pair", { method: "POST", headers: { authorization: basic(session) } });
      return ((await response.json()) as { code: string }).code;
    };
    const paired = ((await (await send(gateway, `/auth/connect/${await pair()}`)).json()) as { token: string }).token;
    const own = (path: string, headers: Record<string, string>) =>
      gateway.fetch(new Request(`http://${projectLabel("p1")}.localhost:3774${path}`, { headers }), noUpgrade) as Promise<Response>;
    const page = await own("/opencode/p1/", { authorization: basic(session), accept: "text/html" });
    const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
    const browser = async () => (await own("/api/info", { cookie })).status;
    const unused = await pair();
    expect([await status(session), await status(paired), await browser(), await status(kept)]).toEqual([200, 200, 200, 200]);

    const socket = await openTestSocket(gateway, session);
    const other = await openTestSocket(gateway, "other-pass");
    let otherClosed = false;
    void other.promise.then(() => (otherClosed = true));
    const reader = await openHeldEvents(gateway, paired);
    const drained = (async () => {
      while (!(await reader.read()).done) continue;
    })();
    try {
      clients.revoke(removed);
      gateway.removeDevice(removed);
      expect(await Promise.race([Promise.all([socket.promise, drained]).then(() => true), Bun.sleep(500).then(() => false)])).toBe(true);
      expect([await status(session), await status(paired), await browser()]).toEqual([401, 401, 401]);
      expect((await send(gateway, `/auth/connect/${unused}`)).status).toBe(401);
      expect([await status(kept), await status(projectPassword)]).toEqual([200, 200]);
      expect(otherClosed).toBe(false);
    } finally {
      gateway.disconnect("p1");
      gateway.disconnect("p2");
    }
  });

  test("a session from before they named their device works only without a worktree, as a device's always has one", async () => {
    const { gateway } = setup();
    // As they were: JSON leaves an undefined device out.
    const before = (worktree: { vmId: string; name: string } | null) => issueSession(projectPassword, "p1", worktree, undefined as unknown as null);
    const status = async (password: string) => (await send(gateway, "/api/info", { headers: { authorization: basic(password) } })).status;
    expect(await status(before(null))).toBe(200);
    expect(await status(before({ vmId: "vm1", name: "ab12cd34" }))).toBe(401);
  });

  test("deleting a project stops its open HTTP response within 500 ms", async () => {
    const { store, gateway } = setup();
    const response = await send(gateway, "/api/download", { headers: { authorization: basic(projectPassword) } });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    const ended = reader.read().then(
      ({ done }) => done,
      () => true,
    );
    store.deleteProject("p1");
    expect(await Promise.race([ended, Bun.sleep(500).then(() => false)])).toBe(true);
  });

  test("an indexed root password follows rotation, duplicate ownership and deletion", () => {
    const { store } = setup();
    const original = store.encryption.fingerprint(projectPassword);
    const rotated = store.encryption.fingerprint("new");
    expect(store.openCodeProjectByFingerprint(original)).toBe("p1");
    store.setOpenCodePassword("p1", "new");
    expect(store.openCodeProjectByFingerprint(original)).toBeNull();
    expect(store.openCodeProjectByFingerprint(rotated)).toBe("p1");
    store.setOpenCodePassword("p2", "new");
    expect(store.openCodeProjectByFingerprint(rotated)).toBe("p1");
    store.deleteProject("p1");
    expect(store.openCodeProjectByFingerprint(rotated)).toBe("p2");
    store.setOpenCodePassword("p2", null);
    expect(store.openCodeProjectByFingerprint(rotated)).toBeNull();
  });

  test("a ticket cannot outlive its project password", async () => {
    const { gateway, store } = setup();
    const headers = { authorization: basic(projectPassword) };
    const ticket = await send(gateway, "/api/experimental/machine/file/ticket", { method: "POST", headers });
    expect(await ticket.json()).toMatchObject({ data: { url: "/api/experimental/machine/file/read?ticket=file-ticket" } });
    store.setOpenCodePassword("p1", "rotated");
    const read = await send(gateway, "/api/experimental/machine/file/read?ticket=file-ticket");
    expect(read.status).toBe(401);
    expect(asked).toHaveLength(1);
  });

  test("a checkout MCP ticket is single-use and cannot authorize another name, location, project or protocol", async () => {
    const { gateway, store, fleet } = setup();
    store.setCheckout("p1", "vm1", "/workspace/app");
    const running = await fleet.opencode("vm1");
    fleet.readyOpenCode = () => running;
    const path = "/api/experimental/client-mcp";
    const headers = { authorization: basic(projectPassword), "x-opencode-ticket": "1" };
    const issue = async () => {
      const reply = await send(gateway, path + "/token?name=editor", { method: "POST", headers });
      const body = (await reply.json()) as { location: { directory: string }; data: { ticket: string; expires_in: number } };
      expect(body.location.directory).toBe("/workspace/app");
      expect(body.data.expires_in).toBe(60);
      return body.data.ticket;
    };
    const upgrade = (url: string) =>
      gateway.fetch(new Request("http://bridge.test" + url, { headers: { upgrade: "websocket" } }), (_, viewer) => {
        viewer.opened({ send() {}, close() {} });
        return undefined;
      });
    const socket = spyOn(running, "socket").mockRejectedValue(new Error("No real connection"));
    const ticket = await issue();
    const query = "?name=editor&ticket=" + ticket;
    for (const invalid of [
      path + query.replace("editor", "other"),
      path + query + "&location[directory]=/other",
      path + query + "&location[directory]=/workspace/app&location[directory]=/workspace/app",
      path + query + "&location[workspace]=other",
      path + query + "&name=editor",
      "/opencode/p2" + path + query,
      "/api/pty/1/connect" + query,
    ]) {
      expect((await upgrade(invalid))?.status).toBe(401);
    }
    expect(socket).not.toHaveBeenCalled();
    expect(await upgrade(path + query)).toBeUndefined();
    expect(socket).toHaveBeenCalledWith(path + "?name=editor&location%5Bdirectory%5D=%2Fworkspace%2Fapp", undefined, true);
    expect((await upgrade(path + query))?.status).toBe(401);
    const scoped = path + "?name=editor&ticket=" + (await issue()) + "&location[directory]=/workspace/app";
    expect(await upgrade(scoped)).toBeUndefined();
    expect(socket).toHaveBeenLastCalledWith(path + "?name=editor&location%5Bdirectory%5D=%2Fworkspace%2Fapp", undefined, true);
    expect((await upgrade(scoped))?.status).toBe(401);
    const moved = await issue();
    store.setCheckout("p1", "vm1", "/workspace/moved");
    expect((await upgrade(path + "?name=editor&ticket=" + moved))?.status).toBe(401);
    store.setCheckout("p1", "vm1", "/workspace/app");
    const old = await issue();
    store.setOpenCodePassword("p1", "rotated");
    expect((await upgrade(path + "?name=editor&ticket=" + old))?.status).toBe(401);
    expect(socket).toHaveBeenCalledTimes(2);
    expect(asked).toHaveLength(0);
  });

  test("an MCP ticket reports only the time left on the issuing session", async () => {
    const { gateway, store, fleet } = setup();
    store.setCheckout("p1", "vm1", "/workspace/app");
    const running = await fleet.opencode("vm1");
    fleet.readyOpenCode = () => running;
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now - sessionSeconds * 1000 + 10_000);
    try {
      const session = issueSession(projectPassword, "p1", null, null);
      clock.mockReturnValue(now);
      const headers = { authorization: basic(session), "x-opencode-ticket": "1" };
      const response = await send(gateway, "/api/experimental/client-mcp/token?name=editor", { method: "POST", headers });
      expect(await response.json()).toMatchObject({ data: { expires_in: 10 } });
    } finally {
      clock.mockRestore();
    }
  });

  test("MCP requests outside the default checkout ticket flow keep OpenCode's validation", async () => {
    const { gateway, store, fleet } = setup();
    store.setCheckout("p1", "vm1", "/workspace/app");
    const running = await fleet.opencode("vm1");
    fleet.readyOpenCode = () => running;
    const path = "/api/experimental/client-mcp/token";
    const headers = { authorization: basic(projectPassword), "x-opencode-ticket": "1" };
    for (const query of ["name=a&name=b", "name=bad+name", "name=editor&location%5Bdirectory%5D=%2Fother"]) {
      await send(gateway, path + "?" + query, { method: "POST", headers });
    }
    await send(gateway, path + "?name=editor", { method: "POST", headers: { authorization: basic(projectPassword) } });
    await send(gateway, path + "?name=editor", { method: "POST", headers: { ...headers, origin: "http://bridge.test" } });
    expect(asked).toHaveLength(5);
    expect(new URL(asked[2]!.path, "http://vm").searchParams.get("location[directory]")).toBe("/other");
  });

  test("an MCP burst bounds unfinished handshakes, admits the next on initialize and drops disconnected waiters", async () => {
    const { gateway, store, fleet } = setup();
    store.setCheckout("p1", "vm1", "/workspace/app");
    const sockets: EventTarget[] = [];
    const opened: (string | null)[] = [];
    const previewServer = (port: number) =>
      new OpenCodeServer("vm1", preview(port), vmPassword, async (url) => {
        opened.push(url.searchParams.get("name"));
        const socket = new EventTarget();
        sockets.push(socket);
        return Object.assign(socket, { close() {}, send() {} }) as unknown as WebSocket;
      });
    let upstream = previewServer(1234);
    fleet.readyOpenCode = () => upstream;
    const viewers: Viewer[] = [];
    const connect = async (path: string) => {
      const headers = { authorization: basic(projectPassword), upgrade: "websocket" };
      await gateway.fetch(new Request("http://bridge.test" + path, { headers }), (_, viewer) => {
        viewers.push(viewer);
        viewer.opened({ send() {}, close() {} });
        return undefined;
      });
    };
    const path = "/api/experimental/client-mcp";
    try {
      for (let i = 0; i < 43; i++) {
        if (i === 40) upstream = previewServer(5678);
        await connect(path + "?name=test" + i);
      }
      expect(sockets).toHaveLength(40);
      await connect("/api/socket");
      expect(sockets).toHaveLength(41);
      viewers[40]!.closed();
      sockets[0]!.dispatchEvent(new MessageEvent("message", { data: "initialize" }));
      sockets[0]!.dispatchEvent(new MessageEvent("message", { data: "tools/list" }));
      await Bun.sleep(0);
      expect(sockets).toHaveLength(42);
      expect(opened.at(-1)).toBe("test41");
      // A fixed 64-start gate made large bursts wait for many rounds of initialize.
      for (let i = 43; i < 264; i++) await connect(path + "?name=test" + i);
      const inFlight = sockets.length;
      expect(inFlight).toBeGreaterThan(65);
      expect(inFlight).toBeLessThan(100);
      gateway.disconnect("p1");
      await Bun.sleep(0);
      expect(sockets).toHaveLength(inFlight);
    } finally {
      gateway.disconnect("p1");
    }
  });

  test("browser upgrades forward only the attachment headers and leave machine authentication to OpenCode", async () => {
    const seen: Record<string, string>[] = [];
    const upstream = new OpenCodeServer("vm1", preview(1234), vmPassword, async (_url, headers) => {
      seen.push(headers);
      throw new Error("No real socket");
    });
    const browser = new Headers({ cookie: "ignored", authorization: basic("ignored"), "x-opencode-browser-other": "ignored" });
    for (const key of ["ticket", "session", "connection", "protocol"]) browser.set("x-opencode-browser-" + key, key);
    await upstream.socket("/api/experimental/browser/tunnel", browser, false).catch(() => {});
    await upstream.socket("/api/socket").catch(() => {});
    await upstream.socket("/api/experimental/machine/link", undefined, false).catch(() => {});
    expect(seen).toEqual([
      {
        "x-preview": previewHeader,
        "x-opencode-browser-ticket": "ticket",
        "x-opencode-browser-session": "session",
        "x-opencode-browser-connection": "connection",
        "x-opencode-browser-protocol": "protocol",
      },
      { "x-preview": previewHeader, authorization: basic(vmPassword) },
      { "x-preview": previewHeader },
    ]);
  });

  test("a kept server sends its preview's credential as it is at each request, as Agent37's follows a new key", async () => {
    const seen: (string | undefined)[] = [];
    let key = "old";
    const upstream = new OpenCodeServer(
      "vm1",
      {
        url: "http://127.0.0.1:1/",
        headers: {
          get "x-key"() {
            return key;
          },
        },
      },
      vmPassword,
      async (_url, headers) => {
        seen.push(headers["x-key"]);
        throw new Error("No real socket");
      },
    );
    await upstream.socket("/api/socket").catch(() => {});
    key = "new";
    await upstream.socket("/api/socket").catch(() => {});
    expect(seen).toEqual(["old", "new"]);
  });

  test("a VM that does not answer gets a fixed error naming nothing of the VM", async () => {
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = closed.port;
    await closed.stop(true);
    const { gateway, calls } = setup({ port });
    const response = await send(gateway, "/opencode/p1/api/session", { headers: { authorization: basic(projectPassword) } });
    expect(response.status).toBe(502);
    expect(calls.forgot).toBe(1);
    await expectNoSecrets(response);
  });

  test("a VM that refuses VM Bridge's password is forgotten, and its answer is not passed on", async () => {
    upstreamStatus = 401;
    const { gateway, calls } = setup();
    const response = await send(gateway, "/opencode/p1/api/session", { headers: { authorization: basic(projectPassword) } });
    expect(response.status).toBe(502);
    expect(calls.forgot).toBe(1);
    await expectNoSecrets(response);
  });
});

test("a prompt's text is found however OpenCode nests it, and cut short", () => {
  expect(promptText({ parts: [{ type: "file", url: "x" }, { type: "text", text: "hello" }] })).toBe("hello");
  expect(promptText({ command: "review", arguments: "" })).toBe("review");
  expect(promptText({ parts: [] })).toBeNull();
  expect(promptText({ text: "a".repeat(300) })!.length).toBe(120);
});

test("removing a device in the dashboard ends the session `vmbridge opencode` gave it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-opencode-"));
  const key = "removed device test key";
  const keys = dashboardKey(dir);
  await keys.set(key);
  keys.close();
  const db = openDatabase(databasePath(dir));
  db.run("INSERT INTO vms (id, provider, name, size, state, created_at) VALUES ('vm1', 'e2b', 'vm1', 'medium', 'sleeping', 0)");
  db.run("INSERT INTO projects (id, url, title, created_at) VALUES ('p1', 'https://example.com/acme/app.git', 'app', 0)");
  db.run("INSERT INTO project_vms (project_id, vm_id, checkout_path, added_at) VALUES ('p1', 'vm1', '/workspace/app', 0)");
  db.run("INSERT INTO opencode_worktrees (project_id, vm_id, name, branch, created_at, last_used_at) VALUES ('p1', 'vm1', 'ab12cd34', 'fix/login', 0, 0)");
  const clients = new Clients(db);
  const access = clients.exchange(clients.createLink("Old laptop").token)!;
  const { id } = clients.authenticate(access)!;
  db.close();
  const fakes = [
    spyOn(Fleet.prototype, "findWorktree").mockResolvedValue({ vmId: "vm1", path: "/workspace/app-worktrees/ab12cd34", branch: "fix/login" }),
    spyOn(Fleet.prototype, "opencode").mockResolvedValue({} as OpenCodeServer),
  ];
  const bridge = await start({ dir, host: "127.0.0.1", port: 0 });
  try {
    const base = `http://127.0.0.1:${bridge.port}`;
    const login = await fetch(`${base}/admin/api/login`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ key }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const launch = await fetch(`${base}/api/vmbridge/opencode`, {
      method: "POST",
      headers: { authorization: `Bearer ${access}` },
      body: JSON.stringify({ remote: "https://example.com/acme/app.git", resume: "ab12cd34" }),
    });
    const events = (await launch.text()).trim().split("\n").map((line) => JSON.parse(line) as OpenCodeLaunchEvent);
    const last = events.at(-1)!;
    if (!("ready" in last)) throw new Error(JSON.stringify(last));
    const { path, password } = last.ready;
    const status = async () => (await fetch(`${base}${path}/vmbridge/status`, { headers: { authorization: basic(password) } })).status;
    expect(await status()).toBe(200);
    expect((await fetch(`${base}/admin/api/clients/${id}`, { method: "DELETE", headers: { "content-type": "application/json", origin: base, cookie } })).status).toBe(200);
    expect(await status()).toBe(401);
  } finally {
    for (const fake of fakes) fake.mockRestore();
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
