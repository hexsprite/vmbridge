import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccessReport, NetworkInfo, Overview } from "@vmbridge/contracts";
import { CloudflareTunnel } from "../src/bun/tunnel.ts";
import { dashboardKey, start } from "../src/index.ts";

const short = "ninechars";
const long = "correct horse battery";

// Never a real tunnel, on a machine that has cloudflared.
const apply = spyOn(CloudflareTunnel.prototype, "apply").mockResolvedValue(undefined);
afterAll(() => apply.mockRestore());

let dir: string;
let bridge: Awaited<ReturnType<typeof start>> | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-password-"));
});
afterEach(async () => {
  await bridge?.stop({ restarting: true });
  bridge = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const api = async <T>(path: string, cookie = "", body?: object) => {
  const origin = `http://127.0.0.1:${bridge!.port}`;
  const response = await fetch(`${origin}/admin/api${path}`, { method: body ? "POST" : "GET", headers: { origin, cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: response.status, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "", value: (await response.json()) as T & { error?: string } };
};
const login = async (key: string) => (await api("/login", "", { key })).cookie;
const setPassword = async (key: string) => {
  const keys = dashboardKey(dir);
  try {
    await keys.set(key);
  } finally {
    keys.close();
  }
};

test("turning the tunnel on takes the current password, and one of at least 12 characters", async () => {
  await setPassword(short);
  bridge = await start({ dir, host: "127.0.0.1", port: 0 });
  let cookie = await login(short);
  const tunnel = (body: object) => api<NetworkInfo>("/network/cloudflare", cookie, body);
  expect((await api<Overview>("/overview", cookie)).value.password).toEqual({ minLength: 8, short: false });

  expect(await tunnel({ enabled: true })).toMatchObject({ status: 400, value: { error: "Type your current password." } });
  expect(await tunnel({ enabled: true, password: "not this one" })).toMatchObject({ status: 403 });
  expect(await tunnel({ enabled: true, password: short })).toMatchObject({ status: 400, value: { error: expect.stringContaining("fewer than 12 characters") } });
  expect((await api<NetworkInfo>("/network", cookie)).value.cloudflare.enabled).toBe(false);
  expect((await api<AccessReport>("/access", cookie)).value.events[0]!.action).toBe("sign-in-failed");

  expect((await api("/key", cookie, { current: short, key: long })).status).toBe(200);
  cookie = await login(long);
  expect((await tunnel({ enabled: true, password: long })).value.cloudflare.enabled).toBe(true);
  // Already on, so nothing more opens up by changing its address or saying so again.
  expect((await tunnel({ hostname: "bridge.example.com" })).status).toBe(200);
  expect((await tunnel({ enabled: true })).status).toBe(200);

  // From here on a shorter one is refused, here and in the terminal.
  expect(await api("/key", cookie, { current: long, key: short })).toMatchObject({ status: 400, value: { error: "The password needs at least 12 characters, because VM Bridge is on the internet." } });
  await expect(setPassword(short)).rejects.toThrow("at least 12 characters");
  // Turning it off asks nothing.
  expect((await tunnel({ enabled: false })).value.cloudflare.enabled).toBe(false);
}, 30_000);

test("an install that is already public with a short password keeps working, and says so", async () => {
  await setPassword(short);
  bridge = await start({ dir, host: "127.0.0.1", port: 0, publicUrl: "https://bridge.example.com" });
  expect(bridge.shortPassword).toBe(true);
  const cookie = await login(short);
  expect((await api<Overview>("/overview", cookie)).value.password).toEqual({ minLength: 12, short: true });
  expect((await api("/key", cookie, { current: short, key: long })).status).toBe(200);
  expect((await api<Overview>("/overview", await login(long))).value.password).toEqual({ minLength: 12, short: false });
}, 30_000);

test("a password from before its length was noted is noted once someone signs in with it", async () => {
  await setPassword(short);
  const { openDatabase } = await import("../src/bun/sqlite.ts");
  const db = openDatabase(join(dir, "main.db"));
  db.run("DELETE FROM secrets WHERE name = 'dashboard.passwordLength'");
  db.close();
  bridge = await start({ dir, host: "127.0.0.1", port: 0, publicUrl: "https://bridge.example.com" });
  expect(bridge.shortPassword).toBe(false);
  expect((await api<Overview>("/overview", await login(short))).value.password.short).toBe(true);
}, 30_000);

test("a new install with a public address needs a long password from the start", async () => {
  const before = process.env.VMBRIDGE_PUBLIC_URL;
  process.env.VMBRIDGE_PUBLIC_URL = "https://bridge.example.com";
  try {
    await expect(setPassword(short)).rejects.toThrow("at least 12 characters, because VM Bridge is on the internet");
    await setPassword(long);
  } finally {
    if (before === undefined) delete process.env.VMBRIDGE_PUBLIC_URL;
    else process.env.VMBRIDGE_PUBLIC_URL = before;
  }
}, 30_000);
