import { Database, type SQLQueryBindings } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { migrate, migrations } from "../db.ts";
import type { Settings, SettingValues } from "../settings.ts";
import type { Sql, SqlValue } from "../sql.ts";
import { copyBeforeChange } from "./backups.ts";

/** `Sql` on bun:sqlite. Statements are cached by their text, so the core can pass SQL strings freely. */
export class BunSql implements Sql {
  constructor(readonly database: Database) {}

  all<T>(sql: string, ...binds: SqlValue[]): T[] {
    return this.database.query<T, SQLQueryBindings[]>(sql).all(...binds);
  }

  one<T>(sql: string, ...binds: SqlValue[]): T | undefined {
    return this.database.query<T, SQLQueryBindings[]>(sql).get(...binds) ?? undefined;
  }

  run(sql: string, ...binds: SqlValue[]): number {
    return this.database.query(sql).run(...binds).changes;
  }

  exec(sql: string) {
    this.database.run(sql);
  }

  transaction<T>(fn: () => T): T {
    return this.database.transaction(fn)();
  }

  unsynced<T>(fn: () => T): T {
    // SQLite refuses to change this inside a transaction, which goes to the disk as a whole.
    if (this.database.inTransaction) return fn();
    // Safe from corruption with the write-ahead log: https://www.sqlite.org/pragma.html#pragma_synchronous
    this.database.run("PRAGMA synchronous = NORMAL");
    try {
      return fn();
    } finally {
      this.database.run("PRAGMA synchronous = FULL");
    }
  }

  close() {
    this.database.close();
  }
}

/** How often the database file is checked for space to give back. */
export const compactEveryMs = 3 * 24 * 60 * 60_000;

/**
 * Gives the disk back the space deleted rows left, at most every 3 days and only when at least a tenth of the file is
 * free: SQLite reuses that space for new rows but never shrinks the file. VACUUM rewrites the whole database and blocks
 * for a few seconds, so it waits for that much to gain. Returns the sizes in bytes when it compacted.
 */
export function compactDatabase(db: BunSql, settings: Pick<Settings, "get" | "set">, now = Date.now()) {
  const last = settings.get("compactedAt");
  if (last !== null && now - last < compactEveryMs) return undefined;
  settings.set("compactedAt", now);
  const pages = () => db.one<{ count: number }>("SELECT page_count AS count FROM pragma_page_count()")!.count;
  const pageSize = db.one<{ size: number }>("SELECT page_size AS size FROM pragma_page_size()")!.size;
  const free = db.one<{ count: number }>("SELECT freelist_count AS count FROM pragma_freelist_count()")!.count;
  const before = pages();
  if (free < before / 10) return undefined;
  db.exec("VACUUM");
  // VACUUM in WAL mode leaves a copy of the whole database in the WAL file until a checkpoint.
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return { before: before * pageSize, after: pages() * pageSize };
}

/** How many migrations a database has had. 0 for a new one. */
function schemaVersion(db: BunSql, legacyVersion = 0) {
  if (!db.one("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'migrations'")) return legacyVersion;
  return db.one<{ version: number | null }>("SELECT MAX(version) AS version FROM migrations")?.version ?? legacyVersion;
}

/** How many migrations a database has had, and who last served from it, without changing it as `openDatabase` may. */
export function inspectDatabase(path: string) {
  const database = new Database(path, { strict: true });
  try {
    const db = new BunSql(database);
    const { user_version: legacyVersion } = database.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
    const schema = schemaVersion(db, legacyVersion);
    const row = schema > 0 ? db.one<{ value: string }>("SELECT value FROM settings WHERE key = 'served'") : undefined;
    return { schema, served: row ? (JSON.parse(row.value) as SettingValues["served"]) : null };
  } finally {
    database.close();
  }
}

export function openDatabase(path: string): BunSql {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Also for a folder made before, or by someone else, with the usual 0755: it holds the key, logs and tunnel files.
    chmodSync(dirname(path), 0o700);
  }
  const database = new Database(path, { create: true, strict: true });
  // The database holds provider keys and tokens: owner-only. WAL side files share the 0700 directory.
  if (path !== ":memory:") chmodSync(path, 0o600);
  database.run("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  const { user_version: legacyVersion } = database.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  const db = new BunSql(database);
  const had = schemaVersion(db, legacyVersion);
  if (path !== ":memory:" && had > 0 && had < migrations.length) copyBeforeChange(database, path);
  migrate(db, legacyVersion);
  return db;
}
