import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyPath, noRoomForCopy, restoreCopy } from "../src/bun/backups.ts";
import { inspectDatabase, openDatabase } from "../src/bun/sqlite.ts";
import { migrations } from "../src/db.ts";
import { version } from "../src/index.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A latest migration that can run on a database that already had it, which the real one may not.
beforeAll(() => void migrations.push("CREATE TABLE IF NOT EXISTS added_by_this_test (x)"));
afterAll(() => void migrations.pop());

/** A database from before the latest migration, with one setting saved. */
function olderDatabase() {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-backups-"));
  temps.push(dir);
  const path = join(dir, "main.db");
  const db = openDatabase(path);
  db.run("INSERT INTO settings (key, value) VALUES ('kept', '1')");
  db.run("DELETE FROM migrations WHERE version = ?", migrations.length);
  db.close();
  return { dir, path, copy: copyPath(path, version) };
}

test("a version copies the database before it changes it, privately, and keeps the last three copies", () => {
  const { dir, path, copy } = olderDatabase();
  expect(existsSync(join(dir, "backups"))).toBe(false);
  openDatabase(path).close();

  expect(statSync(copy).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "backups")).mode & 0o777).toBe(0o700);
  const copied = new Database(copy, { readonly: true });
  expect(copied.query("SELECT MAX(version) AS version FROM migrations").get()).toEqual({ version: migrations.length - 1 });
  expect(copied.query("SELECT value FROM settings WHERE key = 'kept'").get()).toEqual({ value: "1" });
  copied.close();

  // Only its own copies are cleaned up, oldest first.
  for (const [index, name] of ["before-1.0.1.db", "before-1.0.2.db", "before-1.0.3.db", "mine.db"].entries()) {
    writeFileSync(join(dir, "backups", name), "");
    utimesSync(join(dir, "backups", name), index + 1, index + 1);
  }
  const db = openDatabase(path);
  db.run("DELETE FROM migrations WHERE version = ?", migrations.length);
  db.close();
  openDatabase(path).close();
  expect(readdirSync(join(dir, "backups")).sort()).toEqual(["before-1.0.2.db", "before-1.0.3.db", `before-${version}.db`, "mine.db"].sort());
});

test("a database that needs no change is not copied", () => {
  const { dir, path } = olderDatabase();
  openDatabase(path).close();
  rmSync(join(dir, "backups"), { recursive: true });
  openDatabase(path).close();
  expect(existsSync(join(dir, "backups"))).toBe(false);
});

test("a failed change leaves the database as the version before left it", () => {
  const { path } = olderDatabase();
  migrations.push("CREATE TABLE half_done (x)", "SELECT no_such_function()");
  try {
    expect(() => openDatabase(path)).toThrow("no_such_function");
  } finally {
    migrations.splice(-2);
  }
  const db = new Database(path);
  expect(db.query("SELECT MAX(version) AS version FROM migrations").get()).toEqual({ version: migrations.length - 1 });
  expect(db.query("SELECT 1 FROM sqlite_master WHERE name = 'half_done'").get()).toBeNull();
  db.close();
});

test("says when the disk has no room for a copy", () => {
  const { path } = olderDatabase();
  expect(noRoomForCopy(path, 1024)).toContain("1 MB is free");
  expect(noRoomForCopy(path)).toBeNull();
});

test("puts a copy back over a database left mid-write, but not while something has it open", () => {
  const { path, copy } = olderDatabase();
  const open = openDatabase(path);
  open.run("UPDATE settings SET value = '2' WHERE key = 'kept'");
  expect(() => restoreCopy(path, copy)).toThrow("locked");
  expect(open.one("SELECT value FROM settings WHERE key = 'kept'")).toEqual({ value: "2" });
  open.close();

  // Writes still in the write-ahead log, as a killed process leaves them, must not reach the copy.
  const killed = Bun.spawnSync(["bun", "-e", `
    const { Database } = require("bun:sqlite");
    new Database(${JSON.stringify(path)}).run("UPDATE settings SET value = '3' WHERE key = 'kept'");
    process.kill(process.pid, "SIGKILL");`]);
  expect(killed.signalCode).toBe("SIGKILL");
  expect(existsSync(`${path}-wal`)).toBe(true);
  restoreCopy(path, copy);
  expect(existsSync(copy)).toBe(false);
  const db = new Database(path);
  expect(db.query("SELECT value FROM settings WHERE key = 'kept'").get()).toEqual({ value: "1" });
  expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  db.close();
  expect(inspectDatabase(path)).toEqual({ schema: migrations.length - 1, served: null });
});
