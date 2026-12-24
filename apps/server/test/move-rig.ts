import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderId } from "@vmbridge/contracts";
import { openBridge } from "../src/bridge.ts";
import { BunSql, openDatabase } from "../src/bun/sqlite.ts";
import { openSocket } from "../src/bun/socket.ts";
import type { Driver } from "../src/providers/index.ts";
import { folderProviders, type Asked, type Machine } from "./folder-vms.ts";

export const git = (cwd: string, ...args: string[]) => {
  const run = Bun.spawnSync(["git", "-c", "user.name=a", "-c", "user.email=a@example.com", ...args], { cwd });
  if (!run.success) throw new Error(run.stderr.toString());
  return run.stdout.toString();
};
export const save = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
export async function until(check: () => boolean, what: string) {
  for (let tries = 0; tries < 800; tries++) {
    if (check()) return;
    await Bun.sleep(25);
  }
  throw new Error(`Waited too long for ${what}.`);
}

/** Every file under a folder with its mode and content, to tell whether anything there changed. */
export function digest(folder: string) {
  const hash = createHash("sha256");
  const visit = (path: string) => {
    const stat = lstatSync(path);
    hash.update(`${path.slice(folder.length)}\0${stat.mode}\0`);
    if (stat.isSymbolicLink()) hash.update(readlinkSync(path));
    else if (stat.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
    else hash.update(readFileSync(path));
  };
  visit(folder);
  return hash.digest("hex");
}

const open: { dir: string; stop: () => void }[] = [];
/** For `afterEach`. */
export function cleanUp() {
  for (const { dir, stop } of open.splice(0)) {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One VM Bridge on `db`, reaching the providers its own way, so it can be cut off from them as if it had crashed. */
function start(cloud: ReturnType<typeof folderProviders>, db: BunSql) {
  const { life, driver } = cloud.connect();
  const bridge = openBridge({
    db,
    key: () => ({ key: new Uint8Array(32).fill(7), location: "the test", created: false }),
    passwords: {} as never,
    openSocket,
    prepare: ({ migrated, markMigrated }) => void (migrated || markMigrated()),
  });
  const drivers = new Map<ProviderId, Driver>();
  bridge.fleet.driver = (provider) => {
    if (!drivers.has(provider)) drivers.set(provider, driver(provider));
    return drivers.get(provider)!;
  };
  bridge.fleet.reconnectPausesMs = [100];
  bridge.moves.idlePollMs = 50;
  bridge.moves.deletePausesMs = [10, 10];
  return { ...bridge, life };
}
export type TestBridge = ReturnType<typeof start>;

/**
 * A VM on boxd with work on it: a repository with every kind of unpushed work, a worktree of T3's, threads, agent
 * sessions, OpenCode's data, and an automation that came due.
 */
export async function movingVm(from: ProviderId = "boxd") {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-move-"));
  const cloud = folderProviders(dir);
  open.push({ dir, stop: cloud.stop });
  const bridge = start(cloud, openDatabase(":memory:"));
  const { settings, store, fleet } = bridge;
  settings.set("providers", ["boxd", "daytona", "railway", "aws"]);
  settings.set("defaultProvider", from);
  settings.set("t3Version", "1.0.0");

  const vm = await fleet.create({ provider: from });
  const machine = [...cloud.machines.values()][0]!;
  const old = machine.path("workspace");
  const app = join(old, "app");
  save(join(app, "a.txt"), "one\n");
  save(join(app, ".gitignore"), "node_modules\n");
  git(app, "init", "-q", "-b", "main");
  git(app, "add", ".");
  git(app, "commit", "-qm", "first");
  git(app, "worktree", "add", "-q", "-b", "fix", join(old, ".vmbridge/t3/worktrees/app/fix"));
  save(join(old, ".vmbridge/t3/worktrees/app/fix/b.txt"), "only in the worktree\n");
  save(join(app, "a.txt"), "changed\n");
  save(join(app, "new.txt"), "untracked\n");
  save(join(app, "node_modules/esbuild/bin"), "built for one CPU");
  save(join(old, ".vmbridge/claude/projects/-workspace-app/session.jsonl"), "a session\n");
  save(join(old, ".vmbridge/opencode/password"), "opencode password");
  save(join(old, ".vmbridge/opencode/v2/data/opencode.db"), "OpenCode 2 sessions");
  save(machine.path("home/.local/share/opencode/opencode.db"), "T3's OpenCode sessions");
  const state = {
    environmentId: "the-environment",
    tokens: [],
    projects: [{ id: "p1", title: "app", workspaceRoot: "/workspace/app" }],
    threads: [
      { id: "t1", projectId: "p1", title: "Fix login", status: "idle", worktreePath: "/workspace/.vmbridge/t3/worktrees/app/fix" },
      { id: "t2", projectId: "p1", title: "Add tests", status: "completed" },
    ],
    archivedThreads: [{ id: "t3", projectId: "p1", title: "Old one", status: "completed", archivedAt: "2026-01-01T00:00:00Z" }],
    tasks: [{ id: "h1", enabled: true, schedule: { type: "webhook" }, webhook: { path: "/api/hooks/h1/secret" } }],
    messages: [],
  };
  save(join(old, ".vmbridge/t3/userdata/state.json"), JSON.stringify(state));
  store.insertProject({ id: "p1", url: "https://git.example.invalid/acme/app.git", branch: "main", title: "app", createdAt: 1 });
  store.addProjectVm("p1", vm.id);
  store.setCheckout("p1", vm.id, "/workspace/app");
  store.updateVm(vm.id, { opencodePassword: "opencode password" });
  await fleet.ensure(vm.id);
  await until(() => bridge.hub.vmThreads(vm.id).length === 3, "the VM's threads");

  /** VM Bridge dies here: it reaches nothing any more, and a new one starts on the database as it is now. */
  const crash = (dying: TestBridge) => {
    dying.life.dead = true;
    const database = Database.deserialize(dying.store.db instanceof BunSql ? dying.store.db.database.serialize() : new Uint8Array(), { strict: true } as never);
    database.run("PRAGMA foreign_keys = ON");
    void dying.moves.stop(0);
    dying.fleet.close();
    return start(cloud, new BunSql(database));
  };
  const machinesOn = (provider: ProviderId) => [...cloud.machines.values()].filter((entry) => entry.provider === provider);
  return { bridge, cloud, vmId: vm.id, name: vm.name, machine, crash, machinesOn };
}

export const journal = (machine: Machine) => (existsSync(machine.path("journal")) ? readFileSync(machine.path("journal"), "utf8").trim().split("\n") : []);

/** A message as a T3 client sends it, held when the VM is away. Answers whether it was held. */
export function sendMessage({ hub }: TestBridge, text: string) {
  const command = { type: "message.dispatch", commandId: crypto.randomUUID(), threadId: "t1", message: { text } };
  const held = hub.holdsMessage(command);
  if (held) hub.holdCommand(command);
  return held;
}

export const isProgram = (what: string, ...texts: string[]) => (asked: Asked) => asked.what === what && texts.every((text) => asked.text.includes(text));

/** The work is on `machine`, whole, and Git and T3 there work with it. */
export function expectWork(machine: Machine) {
  const at = (path: string) => machine.path(`workspace/${path}`);
  expect(git(at("app"), "status", "--porcelain")).toBe(" M a.txt\n?? new.txt\n");
  expect(git(at(".vmbridge/t3/worktrees/app/fix"), "status", "--porcelain", "--branch")).toBe("## fix\n?? b.txt\n");
  expect(git(at("app"), "worktree", "list", "--porcelain")).toContain(at(".vmbridge/t3/worktrees/app/fix"));
  expect(readFileSync(at(".vmbridge/claude/projects/-workspace-app/session.jsonl"), "utf8")).toBe("a session\n");
  expect(readFileSync(at(".vmbridge/opencode/password"), "utf8")).toBe("opencode password");
  expect(readFileSync(at(".vmbridge/opencode/v2/data/opencode.db"), "utf8")).toBe("OpenCode 2 sessions");
  expect(readFileSync(machine.path("home/.local/share/opencode/opencode.db"), "utf8")).toBe("T3's OpenCode sessions");
}

/** Every step before the exchange, by what the providers are asked for in it, and whether the old VM's agents were stopped by then. */
export const steps = [
  { step: "reading the old VM's files", at: isProgram("boxd run", "mover.mjs scan"), stopped: false },
  { step: "making the new VM", at: isProgram("daytona create"), stopped: false },
  { step: "setting the new VM up", at: isProgram("daytona run", "setup.sh"), stopped: false },
  { step: "making room on it", at: isProgram("daytona run", "uname -m", "df -Pk"), stopped: false },
  { step: "stopping the agents", at: isProgram("boxd run", "would not stop"), stopped: true },
  { step: "sending the files", at: isProgram("boxd run", "mover.mjs send"), stopped: true },
  { step: "receiving the files", at: isProgram("daytona run", "mover.mjs receive"), stopped: true },
  { step: "checking the repositories", at: isProgram("daytona run", "worktree list --porcelain"), stopped: true },
  { step: "starting T3 on the new VM", at: isProgram("daytona start"), stopped: true },
];

/** As if nothing had been tried: the old VM works, with all its files as they were, and nothing else is left to pay for. */
export async function expectAsBefore({ bridge, rig, files, stopped }: { bridge: TestBridge; rig: Awaited<ReturnType<typeof movingVm>>; files: string; stopped: boolean }) {
  const { vmId, machine, cloud } = rig;
  await until(() => cloud.machines.size === 1 && bridge.store.vms().length === 1, "the new VM to go");
  await until(() => bridge.store.vm(vmId)?.state === "ready", "the old VM to come back");
  expect(bridge.store.vm(vmId)).toMatchObject({ provider: "boxd", sandboxId: machine.id });
  expect(digest(machine.path("workspace/app"))).toBe(files);
  expectWork(machine);
  expect(bridge.hub.vmThreads(vmId).map((thread) => thread.id)).toEqual(["t1", "t2", "t3"]);
  // T3 there was stopped at most once, and a message goes to it.
  await bridge.hub.afterHeld(vmId, {});
  bridge.hub.holdCommand({ type: "message.dispatch", commandId: crypto.randomUUID(), threadId: "t1", message: { text: "after" } });
  await until(() => journal(machine).includes("message after"), "a message to the old VM");
  expect(journal(machine).filter((line) => !line.startsWith("message"))).toEqual(stopped ? ["start", "stop", "start"] : ["start"]);
}
