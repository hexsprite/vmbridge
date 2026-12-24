import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectLabel } from "../src/gateway/opencode-auth.ts";
import { start } from "../src/index.ts";

let dir: string;
let bridge: Awaited<ReturnType<typeof start>>;
const host = () => `127.0.0.1:${bridge.port}`;
const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://${host()}${path}`, { headers, redirect: "manual" });
const cookie = () => `vmbridge_session=dashboard; vmb_opencode_${bridge.port}=old`;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-opencode-pages-"));
  bridge = await start({ dir, host: "127.0.0.1", port: 0 });
});

afterAll(async () => {
  await bridge.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("the root stays the dashboard's in a browser that opened OpenCode there before", async () => {
  expect((await get("/", { cookie: cookie() })).headers.get("location")).toBe("/dashboard");
  expect((await get("/assets/app.js", { cookie: cookie() })).status).toBe(404);
});

test("the dashboard clears what OpenCode left at its address once, and keeps its own sign-in", async () => {
  const first = await get("/dashboard", { cookie: cookie() });
  expect(first.headers.get("clear-site-data")).toBe('"cache", "storage"');
  const [dropped, ...others] = first.headers.getSetCookie();
  expect(dropped).toStartWith(`vmb_opencode_${bridge.port}=;`);
  expect(dropped).toContain("Max-Age=0");
  expect(others).toEqual([]);
  const next = await get("/dashboard", { cookie: "vmbridge_session=dashboard" });
  expect(next.headers.has("clear-site-data")).toBe(false);
  expect(next.headers.has("set-cookie")).toBe(false);
});

test("a service worker left at the dashboard's address is replaced by one that removes itself and reloads its pages", async () => {
  for (const path of ["/registerSW.js", "/assets/worker.js", "/opencode/p1/api/worker.js"]) {
    const response = await get(path, { "service-worker": "script", cookie: cookie() });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/javascript");
    expect(response.headers.get("service-worker-allowed")).toBe("/");
  }
  const done: string[] = [];
  const listeners: Record<string, (event: { waitUntil(work: Promise<void>): void }) => void> = {};
  const worker = {
    addEventListener: (name: string, listener: (typeof listeners)[string]) => (listeners[name] = listener),
    skipWaiting: () => done.push("take over"),
    registration: { unregister: async () => done.push("unregister") },
    clients: { matchAll: async () => [{ url: "/dashboard", navigate: async (url: string) => done.push(`load ${url}`) }] },
  };
  new Function("self", await (await get("/registerSW.js", { "service-worker": "script" })).text())(worker);
  let work: Promise<void> | undefined;
  listeners.install!({ waitUntil() {} });
  listeners.activate!({ waitUntil: (promise) => (work = promise) });
  await work;
  expect(done).toEqual(["take over", "unregister", "load /dashboard"]);
});

test("a project's own address and a dev server's page keep their service workers", async () => {
  const headers = { "service-worker": "script" };
  // No such project here, so OpenCode's side answers.
  expect((await get("/sw.js", { ...headers, host: `${projectLabel("none")}.localhost:${bridge.port}` })).status).toBe(404);
  expect((await get("/opencode/p1/w/vm1/ab12cd34/vmbridge/port/5173/sw.js", { ...headers, "x-vmbridge-sidebar": "1" })).status).toBe(401);
});
