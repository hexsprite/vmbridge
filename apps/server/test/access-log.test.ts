import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccessReport, CreatedPairing } from "@vmbridge/contracts";
import { accessEvents, browserName, recordAccess } from "../src/auth/access-log.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { migrations } from "../src/db.ts";
import { dashboardKey, databasePath, pairThisMachine, start, tokenExchange } from "../src/index.ts";
import type { Sql } from "../src/sql.ts";

const day = 86_400_000;
const at = (time: number, run: () => void) => {
  const clock = spyOn(Date, "now").mockReturnValue(time);
  try {
    run();
  } finally {
    clock.mockRestore();
  }
};

describe("the record of sign-ins", () => {
  const rows = (db: Sql) => db.one<{ rows: number }>("SELECT COUNT(*) AS rows FROM access_log")!.rows;

  test("counts failed sign-ins from one place together for an hour, and never other events", () => {
    const db = openDatabase(":memory:");
    const now = Date.now();
    const place = { device: "Chrome on Mac", address: "203.0.113.1" };
    for (let i = 0; i < 40; i++) at(now + i * 60_000, () => recordAccess(db, "sign-in-failed", place));
    at(now + 41 * 60_000, () => recordAccess(db, "sign-in-failed", { ...place, address: "203.0.113.2" }));
    at(now + 3 * 60 * 60_000, () => recordAccess(db, "sign-in-failed", place));
    for (let i = 0; i < 2; i++) at(now + 4 * 60 * 60_000, () => recordAccess(db, "signed-in", place));
    expect(accessEvents(db).map(({ action, address, count }) => [action, address, count])).toEqual([
      ["signed-in", "203.0.113.1", 1],
      ["signed-in", "203.0.113.1", 1],
      ["sign-in-failed", "203.0.113.1", 1],
      ["sign-in-failed", "203.0.113.2", 1],
      ["sign-in-failed", "203.0.113.1", 40],
    ]);
    db.close();
  });

  test("failed sign-ins from any number of addresses stay bounded and push out nothing else", () => {
    const db = openDatabase(":memory:");
    recordAccess(db, "signed-in", { address: "198.51.100.1" });
    db.transaction(() => {
      for (let i = 0; i < 1_300; i++) recordAccess(db, "sign-in-failed", { address: `2001:db8::${i.toString(16)}` });
    });
    expect(rows(db)).toBe(1_001);
    expect(db.one("SELECT 1 FROM access_log WHERE action = 'signed-in'")).toBeDefined();
    db.close();
  });

  test("keeps 90 days", () => {
    const db = openDatabase(":memory:");
    const now = Date.now();
    at(now - 91 * day, () => recordAccess(db, "signed-in", {}));
    at(now - 89 * day, () => recordAccess(db, "signed-out", {}));
    expect(accessEvents(db).map(({ action }) => action)).toEqual(["signed-out"]);
    expect(rows(db)).toBe(1);
    db.close();
  });

  test("names only browsers and systems it knows, whatever the header says", () => {
    const name = (agent: string) => browserName(new Request("http://bridge", { headers: { "user-agent": agent } }));
    expect(name("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36")).toBe("Chrome on Mac");
    expect(name("Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1")).toBe("Safari on iPhone");
    expect(name("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0")).toBe("Edge on Windows");
    expect(name("<script>alert(1)</script>".repeat(1_000))).toBeNull();
  });
});

test("dashboard sessions from before they had an ID get one each, so each can be ended", () => {
  const db = openDatabase(":memory:");
  db.exec("DROP TABLE access_log");
  for (const column of ["id", "browser", "address", "last_used_at"]) db.exec(`ALTER TABLE admin_sessions DROP COLUMN ${column}`);
  for (const hash of ["one", "two"]) db.run("INSERT INTO admin_sessions (token_hash, created_at, expires_at) VALUES (?, 1, 2)", hash);
  db.exec(migrations.find((entry) => entry.includes("CREATE TABLE access_log"))!);
  const ids = db.all<{ id: string }>("SELECT id FROM admin_sessions").map((row) => row.id);
  expect(ids.every(Boolean)).toBe(true);
  expect(new Set(ids).size).toBe(2);
  db.close();
});

describe("on a running VM Bridge", () => {
  const password = "correct horse battery";
  const chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36";
  let dir: string;
  let bridge: Awaited<ReturnType<typeof start>>;
  const base = () => `http://127.0.0.1:${bridge.port}`;
  const api = (path: string, cookie = "", method = "GET", body?: object, agent = chrome) =>
    fetch(`${base()}/admin/api${path}`, {
      method,
      headers: { origin: base(), cookie, "content-type": "application/json", "user-agent": agent },
      body: body && JSON.stringify(body),
    });
  const login = async (key = password, agent = chrome) => (await api("/login", "", "POST", { key }, agent)).headers.get("set-cookie")?.split(";")[0] ?? "";
  const report = async (cookie: string) => (await (await api("/access", cookie)).json()) as AccessReport;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "vmbridge-access-"));
    const key = dashboardKey(dir);
    await key.set(password);
    key.close();
    bridge = await start({ dir, host: "127.0.0.1", port: 0 });
  });
  afterAll(async () => {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("records who did what, and no password, token or value", async () => {
    await login("hunter2 typed by mistake");
    const cookie = await login();
    const created = (await (await api("/pairing", cookie, "POST", { name: "Work laptop" })).json()) as CreatedPairing;
    const link = new URL(created.urls[0]!.url).hash.slice("#token=".length);
    const exchange = await fetch(`${base()}/oauth/token`, {
      method: "POST",
      headers: { "user-agent": chrome },
      body: new URLSearchParams({ grant_type: tokenExchange.grant, subject_token_type: tokenExchange.subject, requested_token_type: tokenExchange.requested, subject_token: link }),
    });
    const { access_token } = (await exchange.json()) as { access_token: string };
    await api("/env", cookie, "PUT", { vars: { DATABASE_URL: "postgres://secret-value", API_KEY: "secret-value-2" } });
    await api("/env/API_KEY", cookie, "DELETE");
    await api("/providers/e2b", cookie, "PUT", { values: { apiKey: "e2b-secret-value" } });
    const db = openDatabase(databasePath(dir));
    const { id } = db.one<{ id: string }>("SELECT id FROM clients")!;
    db.run("INSERT INTO projects (id, url, title, created_at) VALUES ('p1', 'https://github.com/me/shop.git', 'shop', 1)");
    await api(`/clients/${id}`, cookie, "DELETE");
    pairThisMachine("Terminal on box", dir);

    const { events } = await report(cookie);
    expect(events.toReversed().map(({ action, subject, device, address }) => [action, subject, device, address])).toEqual([
      ["sign-in-failed", null, "Chrome on Mac", "127.0.0.1"],
      ["signed-in", null, "Chrome on Mac", "127.0.0.1"],
      ["link-created", "Work laptop", "Chrome on Mac", "127.0.0.1"],
      ["device-paired", "Work laptop", "Chrome on Mac", "127.0.0.1"],
      ["secret-changed", "DATABASE_URL", "Chrome on Mac", "127.0.0.1"],
      ["secret-changed", "API_KEY", "Chrome on Mac", "127.0.0.1"],
      ["secret-removed", "API_KEY", "Chrome on Mac", "127.0.0.1"],
      ["secret-changed", expect.stringMatching(/^E2B /), "Chrome on Mac", "127.0.0.1"],
      ["device-removed", "Work laptop", "Chrome on Mac", "127.0.0.1"],
      ["device-paired", "Terminal on box", "Terminal on this machine", null],
    ]);
    const stored = JSON.stringify(db.all("SELECT * FROM access_log"));
    for (const secret of ["hunter2", password, "secret-value", link, access_token, cookie.split("=")[1]!]) expect(stored).not.toContain(secret);
    db.close();
  });

  test("one browser can be ended, and the others stay signed in", async () => {
    const own = await login();
    const other = await login(password, "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0");
    const { browsers } = await report(own);
    expect(browsers.filter((browser) => browser.current)).toHaveLength(1);
    const target = browsers.find((browser) => browser.name === "Firefox on Windows")!;
    expect(target).toMatchObject({ address: "127.0.0.1", current: false });
    expect((await api(`/browsers/${target.id}`, own, "DELETE")).status).toBe(200);
    expect((await api("/overview", other)).status).toBe(401);
    expect((await api("/overview", own)).status).toBe(200);
    expect((await api(`/browsers/${target.id}`, own, "DELETE")).status).toBe(404);
    expect((await report(own)).events[0]).toMatchObject({ action: "browser-ended", subject: "Firefox on Windows" });
    // Without a session there is nothing to read or end.
    expect((await api("/access")).status).toBe(401);
    expect((await api(`/browsers/${browsers[0]!.id}`, "", "DELETE")).status).toBe(401);
  });
});
