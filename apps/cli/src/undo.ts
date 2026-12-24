import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { childEnv, compiled, copyPath, databasePath, dataDir, EncryptionKeyError, inspectDatabase, restoreCopy, version } from "@vmbridge/server";

/** Where an update keeps the program it replaced: `vmbridge.previous`, beside `vmbridge`. */
export const previousPath = (program: string) => `${program}.previous`;

/**
 * Why the background service last failed to start, for the update waiting for it. The updater of one version reads what
 * the next one wrote, so the name must stay the same.
 */
const startErrorPath = () => join(dataDir(), "start-error.txt");
export const saveStartError = (error: unknown) => writeFileSync(startErrorPath(), reasonOf(error), { mode: 0o600 });
export const clearStartError = () => rmSync(startErrorPath(), { force: true });
export const startError = () => (existsSync(startErrorPath()) ? readFileSync(startErrorPath(), "utf8") : null);

/**
 * How long an update may take to start: a minute, and a second more for every 20 MB of database, which it may copy or
 * rewrite first. A slow disk must not look like a version that does not work.
 */
export const startLimitMs = () => 60_000 + Math.ceil((statSync(databasePath(), { throwIfNoEntry: false })?.size ?? 0) / 20_000_000) * 1_000;

/** An error as a sentence. */
export function reasonOf(error: unknown) {
  const text = (error instanceof Error ? error.message : String(error)).trim();
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** The version before an update: how many migrations its database had, and since when no VM Bridge has served from it. */
export interface Before {
  version: string;
  schema: number;
  until: number | null;
}

/** File times can run a few milliseconds behind the clock. */
const clockSlackMs = 100;

/**
 * Puts the program from before the update to `latest` back, and the database when it changed since. Throws, with nothing
 * changed, when the older program could not use the database: once the new version has served from it, it may hold VMs
 * the copy does not, which VM Bridge would then delete as unknown.
 */
export function undoUpdate(program: string, latest: string, before: Before) {
  const previous = previousPath(program);
  if (!existsSync(previous)) throw new Error(`${previous} is missing.`);
  const path = databasePath();
  const now = inspectDatabase(path);
  if (now.schema !== before.schema) {
    if (now.served?.version === latest) throw new Error(`${latest} has already worked with the database and changed it.`);
    const copy = copyPath(path, latest);
    const made = statSync(copy, { throwIfNoEntry: false })?.mtimeMs;
    // The older version can have saved more after a copy made while it still ran, as by a command of the new one.
    if (before.until === null || made === undefined || made < before.until - clockSlackMs) {
      throw new Error(`${latest} changed the database, and there is no copy from just before.`);
    }
    restoreCopy(path, copy);
  }
  renameSync(previous, program);
}

/**
 * What `vmbridge.previous` can go back to, when this version is an update that has not worked yet: the database was
 * last served by that program. Null otherwise, as after the first good start. Read it with no VM Bridge running.
 */
export function previousVersion(): Before | null {
  if (!compiled || !existsSync(databasePath())) return null;
  const { schema, served } = inspectDatabase(databasePath());
  const previous = previousPath(realpathSync(process.execPath));
  if (!served || served.version === version || !existsSync(previous)) return null;
  const reported = Bun.spawnSync([previous, "--version"], { env: childEnv() }).stdout.toString().trim();
  if (reported !== served.version) return null;
  // One that was killed did not note when. While the database is as it left it, now will do.
  return { ...served, until: schema === served.schema ? Date.now() : served.until };
}

/** A taken port, an address this machine lacks or a missing key stops every version alike. */
const notTheUpdate = (error: unknown) =>
  error instanceof EncryptionKeyError || (error instanceof Error && "code" in error && String(error.code).startsWith("EADDR"));

/** The error to show when an update started in a terminal fails: it undoes the update first, unless that would not help. */
export function undoHere(previous: Before, error: unknown) {
  if (notTheUpdate(error)) return error;
  const failed = `VM Bridge ${version} did not start: ${reasonOf(error)}`;
  try {
    undoUpdate(realpathSync(process.execPath), version, previous);
  } catch (cause) {
    return new Error(`${failed}\nVM Bridge ${previous.version} could not be put back: ${reasonOf(cause)}`);
  }
  return new Error(`${failed}\nVM Bridge ${previous.version} is back, with its data as it was. Run \`vmbridge\` again to start it.`);
}
