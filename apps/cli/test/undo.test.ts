import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { copyPath, databasePath, inspectDatabase, openDatabase, version } from "@vmbridge/server";
import { copyDatabase } from "../../server/src/bun/backups.ts";
import { runningPid } from "../src/process.ts";
import { previousPath, undoUpdate } from "../src/undo.ts";
import { restart } from "../src/update.ts";

let dir: string;
let program: string;
let port: number;
let child: Bun.Subprocess | null = null;
const home = process.env.VMBRIDGE_HOME;

const alive = () => child !== null && child.exitCode === null && child.signalCode === null;
const service = {
  pid: async () => (alive() ? child!.pid : null),
  start: async () => {
    child = Bun.spawn(["bun", join(import.meta.dir, "fake-service.ts"), "--port", String(port)], {
      env: { ...process.env, PROGRAM: program },
      stdio: ["ignore", "ignore", "inherit"],
    });
  },
  stop: async () => {
    child?.kill("SIGKILL");
    await child?.exited;
    return true;
  },
  logLocation: () => "the log",
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-undo-"));
  process.env.VMBRIDGE_HOME = dir;
  program = join(dir, "program");
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  port = probe.port!;
  await probe.stop();
  const db = openDatabase(databasePath());
  db.run("INSERT INTO settings (key, value) VALUES ('kept', '1')");
  db.close();
  writeFileSync(program, "old");
  await service.start();
  while (!runningPid()) await Bun.sleep(20);
});

afterEach(async () => {
  await service.stop();
  if (home === undefined) delete process.env.VMBRIDGE_HOME;
  else process.env.VMBRIDGE_HOME = home;
  rmSync(dir, { recursive: true, force: true });
});

/** Installs an update that behaves as `next` says, restarts on it, and resolves with what went wrong, if anything. */
async function updateTo(next: string, answerMs = 15_000) {
  writeFileSync(previousPath(program), "old");
  writeFileSync(program, next);
  return await restart("9.9.9", program, service, { answerMs, retryMs: 200 }).then(() => null, (error: Error) => error.message);
}

function database() {
  const db = new Database(databasePath());
  const changed = db.query("SELECT 1 FROM migrations WHERE version = 999").get() !== null;
  const settings = Object.fromEntries(db.query<{ key: string; value: string }, []>("SELECT key, value FROM settings").all().map((row) => [row.key, JSON.parse(row.value)]));
  db.close();
  return { changed, settings };
}

test("an update that works stays, and so does what it changed", async () => {
  expect(await updateTo("works")).toBeNull();
  expect(readFileSync(program, "utf8")).toBe("works");
  expect(database()).toMatchObject({ changed: true, settings: { served: { version: "9.9.9" } } });
}, 40_000);

test("an update that fails to start is undone, with its database, and says why", async () => {
  const error = await updateTo("fails");
  expect(error).toContain("VM Bridge 9.9.9 did not start: The new part is broken. ");
  expect(error).toContain(`VM Bridge ${version} is back`);
  expect(readFileSync(program, "utf8")).toBe("old");
  expect(existsSync(previousPath(program))).toBe(false);
  const { changed, settings } = database();
  expect(changed).toBe(false);
  expect(settings.kept).toBe(1);
  // For the dashboard, which the restart logged out of the updater's output.
  expect(settings.failedUpdate).toMatchObject({ version: "9.9.9", reason: expect.stringContaining("The new part is broken") });
  expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("old");
}, 40_000);

test("an update that hangs is undone too", async () => {
  const error = await updateTo("hangs", 3_000);
  expect(error).toContain("did not start: It did not answer within 3 seconds.");
  expect(readFileSync(program, "utf8")).toBe("old");
  expect(database().changed).toBe(false);
}, 40_000);

test("an update that served before it failed keeps its database, and the old program, which can't read it, stays away", async () => {
  const error = await updateTo("serves, then fails");
  expect(error).toContain(`VM Bridge ${version} could not be put back: 9.9.9 has already worked with the database and changed it.`);
  expect(readFileSync(program, "utf8")).toBe("serves, then fails");
  expect(database()).toMatchObject({ changed: true, settings: { served: { version: "9.9.9" } } });
}, 40_000);

test("a copy made while the old version still ran does not go back, since that version saved more after it", async () => {
  await service.stop();
  writeFileSync(previousPath(program), "old");
  writeFileSync(program, "new");
  const { schema } = inspectDatabase(databasePath());
  const db = new Database(databasePath());
  const copy = copyPath(databasePath(), "9.9.9");
  mkdirSync(dirname(copy));
  copyDatabase(db, copy);
  db.run("INSERT INTO migrations (version, applied_at) VALUES (999, 0)");
  db.close();
  const undo = (until: number | null) => () => undoUpdate(program, "9.9.9", { version: "old", schema, until });

  // It stopped a second after the copy, or was killed at a time nobody noted.
  expect(undo(Date.now() + 1_000)).toThrow("no copy from just before");
  expect(undo(null)).toThrow("no copy from just before");
  expect(readFileSync(program, "utf8")).toBe("new");
  expect(database().changed).toBe(true);

  undo(Date.now() - 60_000)();
  expect(readFileSync(program, "utf8")).toBe("old");
  expect(database().changed).toBe(false);
});
