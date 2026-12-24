import { constants, copyFileSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  checksumFor, childEnv, compiled, databasePath, dataDir, inspectDatabase, isNewer, latestVersion, noRoomForCopy, openDatabase, releaseRepo, Settings, version,
} from "@vmbridge/server";
import { localUrl, restartSignal, runningPid, stopProcess } from "./process.ts";
import { service } from "./service.ts";
import { clearStartError, previousPath, reasonOf, startError, startLimitMs, undoUpdate } from "./undo.ts";

/** The release file for this machine, named as install.sh names it. */
function releaseFile() {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("VM Bridge updates itself on macOS and Linux only.");
  let arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : null;
  if (!arch) throw new Error(`There is no VM Bridge release for this CPU (${process.arch}).`);
  // An x64 install under Rosetta on Apple silicon moves to the native build, as install.sh picks it.
  const translated = process.platform === "darwin" && Bun.spawnSync(["sysctl", "-n", "sysctl.proc_translated"], { env: childEnv() }).stdout.toString().trim() === "1";
  if (translated) arch = "arm64";
  return `vmbridge-${process.platform}-${arch}`;
}

async function download(url: string) {
  const response = await fetch(url, { headers: { "user-agent": "vmbridge" }, signal: AbortSignal.timeout(10 * 60_000) });
  if (!response.ok) throw new Error(`Downloading ${url} failed (${response.status}). Nothing was changed.`);
  return response;
}

/** Throws unless SHA256SUMS lists `file` with the SHA-256 of `bytes`. */
export function verifyChecksum(bytes: Uint8Array, sums: string, file: string) {
  const expected = checksumFor(sums, file);
  if (!expected) throw new Error(`The release has no checksum for ${file}. Nothing was changed.`);
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error("The download does not match its checksum. Nothing was changed.");
  }
}

const answers = (url: string) =>
  fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5_000) }).then((response) => response.status < 500, () => false);

/** The background service, as `restart` uses it. Tests bring their own. */
type Manager = Pick<typeof service, "pid" | "start" | "stop" | "logLocation">;

/**
 * Restarts VM Bridge on the program an update just put at `program`. When the background service does not answer in
 * time, the program and database from before the update go back and this throws with the reason. A VM Bridge in a
 * terminal does the same itself, when it is next started there (see `undoHere`).
 */
export async function restart(latest: string, program: string, manager: Manager = service, { answerMs = startLimitMs(), retryMs = 15_000 } = {}) {
  const pid = runningPid();
  if (!pid) return console.log("VM Bridge is not running. Start it with `vmbridge`.");
  if (pid !== (await manager.pid())) {
    return console.log(`VM Bridge is still running in a terminal (process ${pid}). Run \`vmbridge\` again to restart it with ${latest}.`);
  }
  // An address that does not answer now, such as one set outside the service's command, can't tell anything later either.
  const address = localUrl(pid);
  const url = (await answers(address)) ? address : null;

  /** Whether the service started as another process than `before` and answers. */
  const started = async (before: number) => {
    const from = Date.now();
    while (Date.now() - from < answerMs) {
      const next = runningPid();
      if (next && next !== before && (!url || (await answers(url)))) return true;
      // The service manager tries again after a failure, which can be a passing one.
      if (startError() && Date.now() - from > retryMs) return false;
      await Bun.sleep(200);
    }
    return false;
  };

  clearStartError();
  // The service exits cleanly on this signal, so its manager leaves it stopped until it is started again here.
  await stopProcess(pid, restartSignal, 15_000);
  const before = { version, schema: inspectDatabase(databasePath()).schema, until: Date.now() };
  let reason = `It did not answer within ${answerMs / 1000} seconds.`;
  try {
    await manager.start();
    if (await started(pid)) return console.log(`VM Bridge restarted with ${latest}.`);
  } catch (error) {
    reason = reasonOf(error);
  }
  reason = startError() ?? reason;
  clearStartError();

  const failed = `VM Bridge ${latest} did not start: ${reason}`;
  const log = `The service log has more: ${manager.logLocation()}`;
  // Asked to exit for a restart first, which puts no VMs to sleep. Then the service, whose manager would start it again.
  const stuck = await manager.pid();
  if (stuck) await stopProcess(stuck, restartSignal, 15_000);
  await manager.stop();
  try {
    undoUpdate(program, latest, before);
  } catch (error) {
    await manager.start();
    throw new Error(`${failed} ${log}. VM Bridge ${version} could not be put back: ${reasonOf(error)}`);
  }
  const message = `${failed} VM Bridge ${version} is back, with its data as it was.`;
  const db = openDatabase(databasePath());
  new Settings(db).set("failedUpdate", { version: latest, reason: message });
  db.close();
  await manager.start();
  if (!(await started(stuck ?? pid))) throw new Error(`${message} It did not answer either. ${log}`);
  throw new Error(`${message} ${log}`);
}

export async function update({ check }: { check: boolean }) {
  if (!compiled) {
    return console.log(`VM Bridge ${version} runs from source here (with Bun), so it does not update itself. Pull the repository to update.`);
  }
  const latest = await latestVersion();
  if (!isNewer(latest, version)) return console.log(`VM Bridge ${version} is up to date.`);
  if (check) return console.log(`VM Bridge ${latest} is available (this is ${version}). Install it with \`vmbridge update\`.`);

  const noRoom = noRoomForCopy(databasePath());
  if (noRoom) throw new Error(`There is no room for a copy of the database, which an update needs in case it fails: ${noRoom}. Nothing was changed.`);

  const file = releaseFile();
  const base = `https://github.com/${releaseRepo}/releases/download/v${latest}`;
  console.log(`Downloading VM Bridge ${latest} for ${file.replace("vmbridge-", "")}...`);
  const sums = await (await download(`${base}/SHA256SUMS`)).text();
  const bytes = new Uint8Array(await (await download(`${base}/${file}`)).arrayBuffer());
  verifyChecksum(bytes, sums, file);
  // The checksum comes from the same release, so it only catches a broken download. This catches a swapped one. Loaded
  // here, since it would slow the start of every other command.
  const { verifyProvenance } = await import("./provenance.ts");
  await verifyProvenance(bytes);

  // Beside the installed file, so the rename that replaces it is atomic: a running VM Bridge keeps the old file open.
  const target = realpathSync(process.execPath);
  const next = join(dirname(target), `.vmbridge-update-${process.pid}`);
  try {
    writeFileSync(next, bytes, { mode: 0o755 });
    const reported = Bun.spawnSync([next, "--version"], { env: childEnv() }).stdout.toString().trim();
    if (reported !== latest) throw new Error("The downloaded VM Bridge does not run on this machine. Nothing was changed.");
    // A copy, so `vmbridge` is never missing. It costs no space where the disk can share it, as on macOS.
    copyFileSync(target, previousPath(target), constants.COPYFILE_FICLONE);
    renameSync(next, target);
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM")) {
      throw new Error(`VM Bridge can't write to ${dirname(target)}. Nothing was changed.`);
    }
    throw error;
  } finally {
    rmSync(next, { force: true });
  }
  console.log(`Updated VM Bridge from ${version} to ${latest}.`);
  await restart(latest, target);
}

/**
 * The dashboard's Update button, in the background service: runs `vmbridge update` outside the service, since the
 * update stops the service and starts it again on the new release. Rejects with the update's last line when it fails;
 * when it works, this process is stopped first.
 */
export async function updateFromDashboard() {
  const log = join(dataDir(), "update.log");
  writeFileSync(log, "", { mode: 0o600 });
  const code = await service.detached([process.execPath, "update"], log);
  const last = readFileSync(log, "utf8").trim().split("\n").at(-1);
  throw new Error(last || (code === 0 ? "The update finished, but VM Bridge did not restart." : "The update failed."));
}
