import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactDatabase, compactEveryMs, openDatabase } from "../src/bun/sqlite.ts";
import { Clients } from "../src/auth/clients.ts";
import { migrate, migrations } from "../src/db.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { testEncryption } from "./key.ts";

// placement.test.ts covers a database from before some migrations, which then run.
test("migrations an older version applied by PRAGMA user_version are recorded, not run again", () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-db-"));
  try {
    const path = join(dir, "main.db");
    const old = openDatabase(path);
    old.exec(`DROP TABLE migrations; PRAGMA user_version = ${migrations.length};`);
    old.run("INSERT INTO settings (key, value) VALUES ('kept', '1')");
    old.close();

    // Running any migration again would throw on its CREATE TABLE.
    const db = openDatabase(path);
    const versions = db.all<{ version: number }>("SELECT version FROM migrations ORDER BY version").map((row) => row.version);
    expect(versions).toEqual(migrations.map((_, index) => index + 1));
    expect(db.one("SELECT value FROM settings WHERE key = 'kept'")).toEqual({ value: "1" });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the database file gives back the space deleted rows left, at most every 3 days and only when there is enough", () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-db-"));
  try {
    const db = openDatabase(join(dir, "main.db"));
    const settings = new Settings(db);
    db.exec("CREATE TABLE filler (data BLOB NOT NULL)");
    const insert = (rows: number) => db.transaction(() => {
      for (let row = 0; row < rows; row++) db.run("INSERT INTO filler (data) VALUES (?)", new Uint8Array(64 * 1024));
    });
    insert(80);
    db.run("DELETE FROM filler");
    const start = Date.now();
    const sizes = compactDatabase(db, settings, start);
    expect(sizes!.before).toBeGreaterThan(5 * 1024 * 1024);
    expect(sizes!.after).toBeLessThan(sizes!.before / 4);

    // Not again within 3 days, however much is free.
    insert(80);
    db.run("DELETE FROM filler");
    expect(compactDatabase(db, settings, start + compactEveryMs - 1)).toBeUndefined();
    expect(compactDatabase(db, settings, start + compactEveryMs)).toBeDefined();
    // Due, but too little free to be worth rewriting the file.
    insert(80);
    db.run("DELETE FROM filler WHERE rowid = (SELECT MIN(rowid) FROM filler)");
    expect(compactDatabase(db, settings, start + 2 * compactEveryMs)).toBeUndefined();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Takes back the newest migration, so that replaying older ones ends with it. */
const undoPicking = "DROP TABLE project_memory; ALTER TABLE vms DROP COLUMN reason; ALTER TABLE vm_events DROP COLUMN machine;";

test("the upgrade enables existing devices and pending links once, then preserves opt-outs", () => {
  const db = openDatabase(":memory:");
  const clients = new Clients(db);
  const device = clients.exchange(clients.createLink("Laptop").token)!;
  const pending = clients.createLink("Phone");
  // Roll back device permissions and the columns added after them before replaying those migrations.
  db.exec(
    `${undoPicking} ALTER TABLE vm_snapshots DROP COLUMN unfinished_checkpoint; ALTER TABLE vm_snapshots DROP COLUMN opencode_due; ALTER TABLE clients DROP COLUMN manage_links; ALTER TABLE pairing_links DROP COLUMN manage_links;`,
  );
  db.run(
    "DELETE FROM migrations WHERE version > ?",
    migrations.findIndex((sql) => sql.includes("ADD COLUMN manage_links")),
  );
  db.run("INSERT INTO settings (key, value) VALUES ('linkManagers', '[]')");
  migrate(db);
  const id = clients.authenticate(device)!.id;
  expect(clients.links().find((link) => link.id === pending.link.id)?.manageLinks).toBe(true);
  expect(clients.exchange(pending.token)).toBeString();
  expect(clients.list(new Set()).map((entry) => entry.manageLinks)).toEqual([true, true]);
  clients.setManageLinks(id, false);
  migrate(db);
  expect(clients.list(new Set()).find((entry) => entry.id === id)?.manageLinks).toBe(false);
  db.close();
});

test("the move to each provider's own sizes keeps every VM's machine, and one base snapshot where sizes merged", () => {
  const db = openDatabase(":memory:");
  const store = new Store(db, testEncryption);
  db.exec("ALTER TABLE vm_snapshots DROP COLUMN unfinished_checkpoint");
  db.run("DELETE FROM migrations WHERE version > ?", migrations.findIndex((sql) => sql.includes("CREATE TABLE size_moves")));
  store.insertVm({ id: "a", provider: "boxd", name: "a", size: "large", state: "ready", createdAt: 0 });
  store.insertVm({ id: "b", provider: "freestyle", name: "b", size: "small", state: "ready", createdAt: 0 });
  store.recordVmEvent(store.vm("a")!, "create");
  store.saveBase("boxd", "medium", { snapshot: "boxd-base", createdAt: 1 });
  // Freestyle's three sizes were one machine: the newest snapshot stays, and an older one is deleted at Freestyle.
  store.saveBase("freestyle", "small", { snapshot: "older", createdAt: 1 });
  store.saveBase("freestyle", "medium", { builder: "build-vm" });
  store.saveBase("freestyle", "large", { snapshot: "newest", createdAt: 2 });

  db.exec(undoPicking);
  migrate(db);

  expect([store.vm("a")?.size, store.vm("b")?.size]).toEqual(["4x16", "4x8"]);
  expect(db.all("SELECT size FROM vm_events")).toEqual([{ size: "4x16" }]);
  expect(store.base("boxd", "2x8")?.snapshot).toBe("boxd-base");
  expect(db.all("SELECT size, snapshot FROM base_snapshots WHERE provider = 'freestyle'")).toEqual([{ size: "4x8", snapshot: "newest" }]);
  expect(store.retiredSnapshots("freestyle")).toEqual(["older"]);
  // The build VM of a merged size is still deleted on start.
  expect(store.builders("freestyle")).toEqual([{ provider: "freestyle", size: "4x8", builder: "build-vm" }]);
  db.close();
});

test("the one size setting becomes each added provider's size, and rules get their provider's", () => {
  const db = openDatabase(":memory:");
  const old = new Settings(db);
  old.set("providers", ["boxd", "freestyle"]);
  old.set("defaultProvider", "boxd");
  old.set("repoRules", [
    { repo: "acme/api", provider: null, size: "small" },
    { repo: "acme/web", provider: "freestyle", size: "large" },
    { repo: "acme/docs", provider: "boxd", size: null },
  ]);
  db.run(`INSERT INTO settings (key, value) VALUES ('vmSize', '"large"')`);

  const settings = new Settings(db);
  expect(settings.get("vmSizes")).toEqual({ boxd: "4x16", freestyle: "4x8" });
  expect(settings.get("repoRules").map((rule) => rule.size)).toEqual(["1x4", "4x8", null]);
  expect(db.one("SELECT value FROM settings WHERE key = 'vmSize'")).toBeUndefined();
  db.close();
});
