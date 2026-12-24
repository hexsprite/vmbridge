import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardKey, databasePath, openDatabase } from "@vmbridge/server";
import { backup } from "../src/backup.ts";

let dir: string;
const saved = { home: process.env.VMBRIDGE_HOME, key: process.env.VMBRIDGE_ENCRYPTION_KEY };
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-backup-"));
  process.env.VMBRIDGE_HOME = join(dir, "data");
  delete process.env.VMBRIDGE_ENCRYPTION_KEY;
});

afterEach(() => {
  restore("VMBRIDGE_HOME", saved.home);
  restore("VMBRIDGE_ENCRYPTION_KEY", saved.key);
  rmSync(dir, { recursive: true, force: true });
});

test("a backup of a running VM Bridge is one private file that opens on its own, also when the key was a variable", async () => {
  process.env.VMBRIDGE_ENCRYPTION_KEY = "a passphrase that is not kept in the data folder";
  const keys = dashboardKey();
  await keys.set("backup test password");
  // Still open, with its latest write only in the write-ahead log.
  const running = openDatabase(databasePath());
  running.run("INSERT INTO settings (key, value) VALUES ('kept', '1')");
  const file = join(dir, "copy.tar.gz");
  await backup(file);
  running.close();
  keys.close();

  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(dir, "data")).filter((name) => name.startsWith("backup-"))).toEqual([]);
  const opened = join(dir, "opened");
  mkdirSync(opened);
  expect(Bun.spawnSync(["tar", "-xzf", file, "-C", opened]).exitCode).toBe(0);
  expect(readdirSync(opened).sort()).toEqual(["encryption.key", "main.db"]);
  expect(statSync(join(opened, "encryption.key")).mode & 0o077).toBe(0);

  delete process.env.VMBRIDGE_ENCRYPTION_KEY;
  const copy = dashboardKey(opened);
  expect(copy.isSet()).toBe(true);
  copy.close();
  const db = new Database(databasePath(opened));
  expect(db.query("SELECT value FROM settings WHERE key = 'kept'").get()).toEqual({ value: "1" });
  db.close();
});

test("a backup never replaces a file, and leaves none behind when the key is not the database's", async () => {
  dashboardKey().close();
  const file = join(dir, "copy.tar.gz");
  writeFileSync(file, "mine");
  await expect(backup(file)).rejects.toThrow("exists already");
  expect(await Bun.file(file).text()).toBe("mine");

  process.env.VMBRIDGE_ENCRYPTION_KEY = "a passphrase that belongs to another VM Bridge";
  const other = join(dir, "other.tar.gz");
  await expect(backup(other)).rejects.toThrow("not the one");
  expect(existsSync(other)).toBe(false);
});
