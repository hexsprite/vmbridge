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

test("each provider's idle minutes are whole and 1 to 240, and leaving one out goes back to its default", async () => {
  expect(await put("/settings", { providerIdleMinutes: { boat: 60, boxd: 1 } })).toMatchObject({ status: 200, body: { providerIdleMinutes: { boat: 60, boxd: 1 } } });
  for (const minutes of [0, 241, 2.5, "10", null]) {
    expect(await put("/settings", { providerIdleMinutes: { boat: minutes } })).toEqual({ status: 400, body: { error: "Idle minutes must be 1 to 240." } });
  }
  expect((await put("/settings", { providerIdleMinutes: { kubi: 5 } })).status).toBe(400);
  // A dashboard page still open from before each provider had its own sends the old number, which changes nothing.
  expect(await put("/settings", { idleMinutes: 5 })).toMatchObject({ body: { providerIdleMinutes: { boat: 60, boxd: 1 } } });
  expect(await put("/settings", { providerIdleMinutes: { boxd: 1 } })).toMatchObject({ body: { providerIdleMinutes: { boxd: 1 } } });
});

test("a rule's size must be its provider's, or any provider's when the rule names none", async () => {
  expect((await put("/repo-rules", { rules: [{ repo: "acme/api", provider: "daytona", size: "8x16" }] })).status).toBe(400);
  expect((await put("/repo-rules", { rules: [{ repo: "acme/api", provider: null, size: "3x7" }] })).status).toBe(400);
  // boxd's, kept whichever provider is the default.
  expect(await put("/repo-rules", { rules: [{ repo: "acme/api", provider: null, size: "4x16" }] })).toMatchObject({ status: 200 });
});
