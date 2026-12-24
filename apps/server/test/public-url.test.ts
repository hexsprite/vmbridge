import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicOrigin } from "../src/bun/network.ts";
import { requestOrigin } from "../src/bun/tunnel.ts";
import { dashboardKey, start } from "../src/index.ts";

describe("VMBRIDGE_PUBLIC_URL", () => {
  test("keeps only the origin, takes a bare name as HTTPS, and is unset when empty", () => {
    expect(publicOrigin(undefined)).toBeNull();
    expect(publicOrigin("  ")).toBeNull();
    expect(publicOrigin("https://VMBridge.up.railway.app/dashboard?x=1")).toBe("https://vmbridge.up.railway.app");
    expect(publicOrigin("vmbridge.up.railway.app")).toBe("https://vmbridge.up.railway.app");
    expect(publicOrigin("http://bridge.internal:8080/")).toBe("http://bridge.internal:8080");
  });

  test("stops the start when it is not an address, such as a Railway reference with no domain behind it", () => {
    for (const value of ["https://", "ftp://bridge.example.com", "https://user:pass@bridge.example.com", "https://${{RAILWAY_PUBLIC_DOMAIN}}"]) {
      expect(() => publicOrigin(value)).toThrow("VMBRIDGE_PUBLIC_URL must be an address");
    }
  });

  test("a request for its name came over HTTPS, through the proxy that serves it, and nothing else changes", () => {
    const request = (host: string) => new Request("http://10.0.0.5:3774/admin/api/login", { headers: { host, "x-real-ip": "203.0.113.9" } });
    const publicUrl = "https://vmbridge.up.railway.app";
    expect(requestOrigin(request("vmbridge.up.railway.app"), "10.0.0.1", false, publicUrl)).toEqual({ address: "10.0.0.1", secure: true });
    expect(requestOrigin(request("VMBRIDGE.up.railway.app:443"), "10.0.0.1", false, publicUrl).secure).toBe(true);
    expect(requestOrigin(request("10.0.0.5:3774"), "10.0.0.1", false, publicUrl).secure).toBe(false);
    expect(requestOrigin(request("vmbridge.up.railway.app"), "10.0.0.1", false, null).secure).toBe(false);
    // A plain HTTP public address is plain HTTP all the way.
    expect(requestOrigin(request("bridge.internal:8080"), "10.0.0.1", false, "http://bridge.internal:8080").secure).toBe(false);
  });
});

describe("behind a proxy with its own address", () => {
  const password = "public address test key";
  const name = "vmbridge.up.railway.app";
  let dir: string;
  let bridge: Awaited<ReturnType<typeof start>>;
  const api = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    fetch(`http://127.0.0.1:${bridge.port}/admin/api${path}`, {
      ...init,
      headers: { host: name, origin: `https://${name}`, "content-type": "application/json", "x-forwarded-proto": "https", ...init.headers },
    });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "vmbridge-public-"));
    const key = dashboardKey(dir);
    await key.set(password);
    key.close();
    bridge = await start({ dir, host: "127.0.0.1", port: 0, publicUrl: `https://${name}/` });
  });

  afterAll(async () => {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("lists the address first, answers the dashboard API on its name, and hands out pairing links for it", async () => {
    const network = await bridge.network();
    expect(network.addresses[0]).toEqual({ kind: "public", label: "Public address", url: `https://${name}` });

    expect((await api("/auth")).status).toBe(200);
    const login = await api("/login", { method: "POST", body: JSON.stringify({ key: password }) });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get("set-cookie")!;
    // The browser is on HTTPS, so the session cookie is the Secure one.
    expect(setCookie).toStartWith("__Host-");
    expect(setCookie).toContain("Secure");
    const cookie = setCookie.split(";")[0]!;

    const pairing = await api("/pairing", { method: "POST", headers: { cookie }, body: JSON.stringify({ name: "Laptop" }) });
    expect(pairing.status).toBe(200);
    const { urls } = (await pairing.json()) as { urls: { kind: string; url: string }[] };
    expect(urls[0]!.kind).toBe("public");
    expect(urls[0]!.url).toStartWith(`https://${name}/pair#token=`);
  });

  test("wrong passwords from other visitors do not keep a browser that logged in before from logging in again", async () => {
    const login = (key: string, headers: Record<string, string> = {}) => api("/login", { method: "POST", headers, body: JSON.stringify({ key }) });
    const cookie = (await login(password)).headers.get("set-cookie")!.split(";")[0]!;
    expect((await api("/logout", { method: "POST", headers: { cookie }, body: "{}" })).headers.get("set-cookie")).toBeNull();
    // Every visitor has the proxy's address here, whatever its headers say.
    for (let i = 0; i < 5; i++) expect((await login("wrong password", { "x-real-ip": `203.0.113.${i}` })).status).toBe(401);
    expect((await login(password, { "x-real-ip": "203.0.113.9" })).status).toBe(429);
    expect((await login(password, { cookie })).status).toBe(200);
  });

  test("the healthcheck's own name still gets the dashboard page, and other names still get no API", async () => {
    const page = await fetch(`http://127.0.0.1:${bridge.port}/dashboard`, { headers: { host: "healthcheck.railway.app" } });
    expect(page.status).toBe(200);
    expect((await api("/auth", { headers: { host: "rebind.attacker.example", origin: "https://rebind.attacker.example" } })).status).toBe(421);
  });
});
