import { closeSync, existsSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { backupInto, childEnv, databasePath, dataDir, noRoomForCopy } from "@vmbridge/server";

/**
 * `vmbridge backup`: the database and the key that opens it, in one file only the user can read. There is no restore
 * command: VM Bridge deletes VMs it does not know, so one started from an old backup would delete the newer VMs.
 */
export async function backup(file = `vmbridge-backup-${new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}.tar.gz`) {
  if (!existsSync(databasePath())) throw new Error(`There is nothing to back up yet: ${databasePath()} does not exist.`);
  const noRoom = noRoomForCopy(databasePath());
  if (noRoom) throw new Error(`There is no room for a backup: ${noRoom}.`);
  const target = resolve(file);
  if (existsSync(target)) throw new Error(`${target} exists already. Choose another name.`);
  // Private from its first byte, and never over a file made meanwhile.
  const out = openSync(target, "wx", 0o600);
  let done = false;
  try {
    // Beside the database, in a folder only the user can open.
    const folder = mkdtempSync(join(dataDir(), "backup-"));
    try {
      writeFileSync(join(folder, "encryption.key"), backupInto(folder, dataDir()), { mode: 0o600 });
      const tar = Bun.spawn(["tar", "-czf", "-", "-C", folder, basename(databasePath()), "encryption.key"], { stdin: "ignore", stdout: out, stderr: "pipe", env: childEnv() });
      const [problem, code] = await Promise.all([new Response(tar.stderr).text(), tar.exited]);
      if (code !== 0) throw new Error(`The backup could not be written: ${problem.trim() || `tar ended with code ${code}`}`);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    done = true;
  } finally {
    closeSync(out);
    if (!done) rmSync(target, { force: true });
  }
  console.log(`Saved to ${target} (${Math.ceil(statSync(target).size / 1024 / 1024)} MB): VM Bridge's database, and the encryption key that opens it.`);
  console.log("Anyone with this file can use your provider keys and sign-ins, so keep it somewhere private.");
  console.log("Don't start VM Bridge from it while you have newer VMs: VM Bridge deletes VMs it does not know.");
}
