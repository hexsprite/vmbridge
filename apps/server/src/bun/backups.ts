import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { version } from "../../../../package.json" with { type: "json" };

/** Copies kept from before earlier versions changed the database. */
const keptCopies = 3;

/**
 * The copy a version makes of the database before it first changes it. The updater of the version before looks for it
 * here when the new one does not start, so the name must stay the same.
 */
export const copyPath = (database: string, by: string) => join(dirname(database), "backups", `before-${by}.db`);

const megabytes = (bytes: number) => `${Math.ceil(bytes / 1024 / 1024)} MB`;

function freeBytes(dir: string) {
  const { bavail, bsize } = statfsSync(dir);
  return bavail * bsize;
}

/** Why a copy of the database would not fit on its disk, or null when it does. */
export function noRoomForCopy(database: string, free = freeBytes(dirname(database))): string | null {
  if (!existsSync(database)) return null;
  // Twice the size: the copy, and what the database itself may need for the change.
  const size = [database, `${database}-wal`].reduce((total, file) => total + (statSync(file, { throwIfNoEntry: false })?.size ?? 0), 0);
  return free < size * 2 ? `it needs ${megabytes(size * 2)} in ${dirname(database)}, and ${megabytes(free)} is free` : null;
}

/** Writes a complete copy of an open database to `to`, readable only by its owner. Safe while VM Bridge writes to it. */
export function copyDatabase(database: Database, to: string) {
  if (existsSync(to)) throw new Error(`${to} already exists`);
  // Private from its first byte. The SQLite of macOS refuses a file made for it before, even an empty one.
  const umask = process.umask(0o077);
  try {
    database.query("VACUUM INTO ?").run(to);
  } catch (error) {
    rmSync(to, { force: true });
    throw error;
  } finally {
    process.umask(umask);
  }
}

/**
 * Copies the database before this version changes it, and keeps the last few such copies. Without room it goes on, as a
 * VM Bridge that does not run would leave VMs running with nothing to put them to sleep.
 */
export function copyBeforeChange(database: Database, path: string) {
  const copy = copyPath(path, version);
  const dir = dirname(copy);
  try {
    const noRoom = noRoomForCopy(path);
    if (noRoom) throw new Error(noRoom);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    // Written beside it first, so a start cut short leaves no half copy under the name.
    const next = `${copy}.${process.pid}.tmp`;
    rmSync(next, { force: true });
    copyDatabase(database, next);
    renameSync(next, copy);
  } catch (error) {
    console.error(`[database] VM Bridge ${version} changes the database without a copy of it from before: ${error instanceof Error ? error.message : String(error)}.`);
    return;
  }
  const age = (file: string) => statSync(join(dir, file)).mtimeMs;
  const copies = readdirSync(dir).filter((file) => /^before-.+\.db$/.test(file)).sort((a, b) => age(b) - age(a));
  for (const file of copies.slice(keptCopies)) rmSync(join(dir, file), { force: true });
}

/**
 * Puts `copy` in the database's place. Only for a database no VM Bridge has served from since the copy: VMs made after
 * it would be missing, and the clean-up of unknown VMs would delete them.
 */
export function restoreCopy(path: string, copy: string) {
  const database = new Database(path, { strict: true });
  try {
    // Folds the write-ahead log into the file and removes it, as it must not be applied to the copy. It throws while
    // anything else has the database open.
    database.run("PRAGMA busy_timeout = 5000");
    database.run("PRAGMA journal_mode = DELETE");
  } finally {
    database.close();
  }
  renameSync(copy, path);
}
