import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactDatabase, compactEveryMs, openDatabase } from "../src/bun/sqlite.ts";
import { Clients } from "../src/auth/clients.ts";
import { migrate, migrations } from "../src/db.ts";
import { Settings } from "../src/settings.ts";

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

test("the upgrade enables existing devices and pending links once, then preserves opt-outs", () => {
  const db = openDatabase(":memory:");
  const clients = new Clients(db);
  const device = clients.exchange(clients.createLink("Laptop").token)!;
  const pending = clients.createLink("Phone");
  db.exec("ALTER TABLE clients DROP COLUMN manage_links; ALTER TABLE pairing_links DROP COLUMN manage_links;");
  db.run("DELETE FROM migrations WHERE version = ?", migrations.length);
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
