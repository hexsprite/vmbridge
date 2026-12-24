import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { childEnv, compiled, version } from "@vmbridge/server";
import { stopProcess } from "./process.ts";
import { downloadRelease, verifyAttestation } from "./release.ts";

/** The app in each release, for both kinds of Mac. apps/menubar/bundle.sh makes it. */
const releaseFile = "vmbridge-menubar-darwin.zip";
const appName = "VM Bridge.app";
const installedApp = () => join(homedir(), "Applications", appName);

function run(command: string[]) {
  const result = Bun.spawnSync(command, { env: childEnv() });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || `${command[0]} failed.`);
  return result.stdout.toString().trim();
}

/** What the app was built from, which most releases leave as it was. */
function sourceOf(app: string) {
  const plist = join(app, "Contents", "Info.plist");
  if (!existsSync(plist)) return null;
  const result = Bun.spawnSync(["plutil", "-extract", "VMBridgeSource", "raw", "-o", "-", plist], { env: childEnv() });
  return result.exitCode === 0 ? result.stdout.toString().trim() : null;
}

function processesOf(app: string) {
  const executable = join(app, "Contents", "MacOS", "VM Bridge");
  return run(["ps", "-axwwo", "pid=,comm="])
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.slice(line.indexOf(" ")).trim() === executable)
    .map((line) => Number.parseInt(line, 10));
}

/** Opens the installed app. False when macOS could not, which leaves it installed. */
const openApp = () => Bun.spawnSync(["open", installedApp()], { env: childEnv() }).exitCode === 0;
const notOpened = "The menu bar app is installed, but did not open. Open it from ~/Applications.";

/**
 * Installs the zipped app, ending the installed one if it runs. Changes nothing when that one was built from the same
 * source: macOS asks about the saved password again after the app changes.
 */
async function installApp(zipped: Uint8Array) {
  const app = installedApp();
  mkdirSync(dirname(app), { recursive: true });
  // Beside the installed app, so replacing it is a rename on the same disk.
  const work = mkdtempSync(join(dirname(app), ".vmbridge-menubar-"));
  try {
    const zip = join(work, releaseFile);
    writeFileSync(zip, zipped);
    verifyAttestation(zip);
    run(["ditto", "-x", "-k", zip, work]);
    const next = join(work, appName);
    const source = sourceOf(next);
    if (source && source === sourceOf(app)) return { changed: false, wasRunning: false };

    const running = processesOf(app);
    const old = join(work, "old.app");
    const replaces = existsSync(app);
    if (replaces) renameSync(app, old);
    try {
      renameSync(next, app);
    } catch (error) {
      if (replaces) renameSync(old, app);
      throw error;
    }
    for (const pid of running) await stopProcess(pid, "SIGTERM", 5_000);
    return { changed: true, wasRunning: running.length > 0 };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** `vmbridge menubar`: installs the app from the release this VM Bridge came from, and opens it. */
export async function menubar() {
  if (process.platform !== "darwin") throw new Error("The menu bar app runs on macOS only.");
  if (!compiled) {
    return console.log(`VM Bridge ${version} runs from source here (with Bun). Build the app from it with \`apps/menubar/bundle.sh --install\`.`);
  }
  console.log("Downloading the menu bar app...");
  const { changed } = await installApp(await downloadRelease(version, releaseFile));
  if (!openApp()) throw new Error(notOpened);
  if (!changed) return console.log("The menu bar app was up to date already.");
  console.log("VM Bridge is in your menu bar. `vmbridge update` keeps it up to date.");
}

/** Updates the app where it is installed. VM Bridge itself is updated by now, so a failure here is only told. */
export async function updateMenubar(release: string) {
  if (process.platform !== "darwin" || !existsSync(installedApp())) return;
  try {
    const { changed, wasRunning } = await installApp(await downloadRelease(release, releaseFile));
    if (changed) console.log("Updated the menu bar app.");
    if (wasRunning && !openApp()) console.log(notOpened);
  } catch (error) {
    console.log(`The menu bar app was not updated. ${error instanceof Error ? error.message : String(error)}`);
    console.log("Try again with `vmbridge menubar`.");
  }
}
