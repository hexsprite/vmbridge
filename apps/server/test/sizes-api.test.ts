import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardKey, start } from "../src/index.ts";

const password = "correct horse battery";
let dir: string;
let bridge: Awaited<ReturnType<typeof start>>;
let cookie: string;

const put = async (path: string, body: unknown) => {
  const origin = `http://127.0.0.1:${bridge.port}`;
  const response = await fetch(`${origin}/admin/api${path}`, {
    method: "PUT",
    headers: { origin, cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-sizes-"));
  const key = dashboardKey(dir);
  await key.set(password);
  key.close();
  bridge = await start({ dir, host: "127.0.0.1", port: 0 });
  const origin = `http://127.0.0.1:${bridge.port}`;
  const login = await fetch(`${origin}/admin/api/login`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ key: password }),
  });
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
});

afterAll(async () => {
  await bridge.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("each provider's size for new VMs must be one it lists", async () => {
  expect(await put("/settings", { vmSizes: { boxd: "8x32", boat: "16x32" } })).toMatchObject({ status: 200, body: { vmSizes: { boxd: "8x32", boat: "16x32" } } });
  expect(await put("/settings", { vmSizes: { daytona: "8x16" } })).toEqual({ status: 400, body: { error: "Pick one of Daytona's sizes." } });
});

test("a rule's size must be its provider's, or any provider's when the rule names none", async () => {
  expect((await put("/repo-rules", { rules: [{ repo: "acme/api", provider: "daytona", size: "8x16" }] })).status).toBe(400);
  expect((await put("/repo-rules", { rules: [{ repo: "acme/api", provider: null, size: "3x7" }] })).status).toBe(400);
  // boxd's, kept whichever provider is the default.
  expect(await put("/repo-rules", { rules: [{ repo: "acme/api", provider: null, size: "4x16" }] })).toMatchObject({ status: 200 });
});

test("a repository is kept separate with the sign-ins it is allowed, and nothing else is saved", async () => {
  const rules = (separate: unknown) => put("/repo-rules", { rules: [{ repo: "acme/api", provider: null, size: null, separate }] });
  expect((await rules({ github: false, agent: "claude", token: "x" })).body).toEqual([
    { repo: "acme/api", provider: null, size: null, separate: { github: false, agent: "claude" } },
  ] as never);
  const each = (vmPerThread: unknown) => put("/repo-rules", { rules: [{ repo: "acme/api", provider: null, size: null, vmPerThread }] });
  expect((await each(true)).body).toEqual([{ repo: "acme/api", provider: null, size: null, vmPerThread: true }] as never);
  expect((await each("yes")).body).toEqual([{ repo: "acme/api", provider: null, size: null }] as never);
  expect((await rules({ github: false, agent: "someone" })).status).toBe(400);
  expect((await rules({ agent: null })).status).toBe(400);
  expect((await rules(null)).status).toBe(400);
});

test("the hosts a repository may reach are saved as hosts, each once", async () => {
  const rules = (hosts: unknown) => put("/repo-rules", { rules: [{ repo: "acme/api", provider: null, size: null, limitInternet: { hosts } }] });
  expect((await rules([" API.example.com ", "*.example.org", "api.example.com"])).body).toEqual([
    { repo: "acme/api", provider: null, size: null, limitInternet: { hosts: ["*.example.org", "api.example.com"] } },
  ] as never);
  expect((await rules([])).body).toEqual([{ repo: "acme/api", provider: null, size: null, limitInternet: { hosts: [] } }] as never);
  for (const host of ["https://example.com", "example.com/path", "example.com:443", "*", "*.com.", "10.0.0.1", "localhost", "a b.com", "", 7]) {
    expect([host, (await rules([host])).status]).toEqual([host, 400]);
  }
});

test("a repository's own variables are saved with its rule, show only their names, and are not lost with it", async () => {
  const send = async (method: string, path: string, body?: unknown) => {
    const origin = `http://127.0.0.1:${bridge.port}`;
    const response = await fetch(`${origin}/admin/api${path}`, { method, headers: { origin, cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as unknown };
  };
  const rule = { repo: "acme/api", provider: null, size: null };
  await put("/repo-rules", { rules: [] });
  expect(await put("/repo-env", { repo: "acme/api", vars: { DATABASE_URL: "postgres://side", TOKEN: "t" } })).toEqual({ status: 200, body: [{ ...rule, env: ["DATABASE_URL", "TOKEN"] }] as never });
  expect((await put("/repo-env", { repo: "acme/api", vars: { PATH: "/tmp" } })).status).toBe(400);
  expect((await put("/repo-env", { repo: "nonsense", vars: { A: "1" } })).status).toBe(400);
  // A page that sends other names, or no rule, changes none of them.
  expect((await put("/repo-rules", { rules: [{ ...rule, size: "4x16", env: ["OTHER"] }] })).body).toEqual([{ ...rule, size: "4x16", env: ["DATABASE_URL", "TOKEN"] }] as never);
  expect(await put("/repo-rules", { rules: [] })).toEqual({ status: 400, body: { error: "acme/api has environment variables of its own. Remove them first." } });
  expect(JSON.stringify((await send("GET", "/overview")).body)).not.toContain("postgres://side");
  await send("DELETE", "/repo-env/TOKEN?repo=Acme%2FAPI");
  expect((await send("DELETE", "/repo-env/DATABASE_URL?repo=acme%2Fapi")).body).toEqual([{ ...rule, size: "4x16" }]);
  expect((await send("DELETE", "/repo-env/ANY?repo=acme%2Fother")).body).toEqual([{ ...rule, size: "4x16" }]);
  expect((await put("/repo-rules", { rules: [] })).body).toEqual([] as never);
});

test("a repository's setup script is saved with its rule and listed, and a blank one is left out", async () => {
  const rules = (setupScript?: unknown) => put("/repo-rules", { rules: [{ repo: "acme/api", provider: null, size: null, setupScript }] });
  expect((await rules("sudo apt-get install -y jq\r\nmeteor --version\n")).body).toEqual([
    { repo: "acme/api", provider: null, size: null, setupScript: "sudo apt-get install -y jq\nmeteor --version\n" },
  ] as never);
  const origin = `http://127.0.0.1:${bridge.port}`;
  const overview = (await (await fetch(`${origin}/admin/api/overview`, { headers: { cookie } })).json()) as { repoSetups: unknown };
  expect(overview.repoSetups).toEqual([{ repo: "acme/api", source: "dashboard", snapshot: { state: "none" } }]);
  expect((await rules("  \n")).body).toEqual([{ repo: "acme/api", provider: null, size: null }] as never);
  expect((await rules(42)).status).toBe(400);
  expect(await rules("x".repeat(64 * 1024 + 1))).toEqual({ status: 400, body: { error: "Keep the setup script under 64 KB." } });
});
