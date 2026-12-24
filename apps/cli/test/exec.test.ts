import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DeviceVm } from "@vmbridge/contracts";
import { localBridge, until } from "./local-bridge.ts";

let bridge: Awaited<ReturnType<typeof localBridge>>;
let repository: string;

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, stderr: "pipe" });
  if (!result.success) throw new Error(result.stderr.toString());
}

beforeAll(async () => {
  const url = "https://github.com/acme/app.git";
  bridge = await localBridge({ github: (dir) => ({ [url]: join(dir, "origin.git") }) });
  repository = join(bridge.dir, "app");
  git(bridge.dir, "init", "--quiet", "--bare", "origin.git");
  git(bridge.dir, "clone", "--quiet", "origin.git", "app");
  await Bun.write(join(repository, "README.md"), "main\n");
  git(repository, "add", ".");
  git(repository, "commit", "--quiet", "-m", "first");
  git(repository, "push", "--quiet", "origin", "main");
  git(repository, "remote", "set-url", "origin", url);
}, 60_000);
afterAll(() => bridge.stop(), 60_000);
beforeEach(() => void bridge.vms.events.splice(0));

const exec = (...command: string[]) => bridge.vb(["exec", "--", ...command], repository);
const listed = async () => JSON.parse((await bridge.vb(["ls", "--json"])).out) as DeviceVm[];
const project = async () => (await listed()).find((vm) => vm.projects.length)!;
const checkouts = (machine: string) => {
  const folder = join(bridge.vms.home(machine), "workspace/.worktrees/app");
  return existsSync(folder) ? readdirSync(folder) : [];
};
/** The test's own commands that still run. VM Bridge runs some too, such as to read a VM's load. */
const running = () => [...bridge.vms.running.values()].filter(({ command }) => command.includes("sleep 300")).length;

/** Starts a command and waits until it runs on its VM. */
async function begin(args: string[]) {
  const child = bridge.spawn(args, repository);
  const reader = child.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("up\n");
  const end = async () => ({ code: await child.exited, err: await child.stderr.text() });
  return { child, end };
}
const forever = ["sh", "-c", "echo up; sleep 300 & sleep 300"];

test("gives back a command's output, exactly as quoted, and its exit code", async () => {
  const words = ["a b", "$HOME", "it's", "*", "", "--help", "two\nlines", 'é"\\'];
  expect(await exec("printf", "%s\n", ...words)).toEqual({ out: words.map((word) => `${word}\n`).join(""), err: "", code: 0 });
  expect(await exec("sh", "-c", "echo out; echo err >&2; cat; exit 42")).toEqual({ out: "out\n", err: "err\n", code: 42 });
  expect(await exec("no-such-program")).toMatchObject({ out: "", code: 127 });
}, 30_000);

test("runs in a clean checkout of the current branch on the repository's VM, and removes it unless it holds work", async () => {
  git(repository, "switch", "--quiet", "-c", "feature");
  await Bun.write(join(repository, "README.md"), "feature\n");
  git(repository, "commit", "--quiet", "-am", "second");
  expect(await exec("cat", "README.md")).toEqual({ out: "main\n", err: "origin has no branch feature, so this runs on main.\n", code: 0 });
  git(repository, "push", "--quiet", join(bridge.dir, "origin.git"), "feature");
  expect(await exec("cat", "README.md")).toEqual({ out: "feature\n", err: "", code: 0 });
  git(repository, "switch", "--quiet", "main");

  const { sandboxId, name } = await project();
  expect(checkouts(sandboxId!)).toEqual([]);
  const { err, code } = await exec("sh", "-c", "echo draft > notes.md");
  const [kept] = checkouts(sandboxId!);
  expect(err).toBe(`The command left changes that are not pushed, so its checkout stays on ${name}: /workspace/.worktrees/app/${kept}\n`);
  expect(code).toBe(0);
  // Every one of them ran on the VM the first command made.
  expect(await listed()).toHaveLength(1);
}, 30_000);

test("runs several commands at once", async () => {
  const answers = await Promise.all([1, 2, 3, 4].map((code) => exec("sh", "-c", `echo ${code}; exit ${code}`)));
  expect(answers).toEqual([1, 2, 3, 4].map((code) => ({ out: `${code}\n`, err: "", code })));
}, 30_000);

test("Ctrl+C, or a lost connection, stops the command and all it started", async () => {
  const { sandboxId } = await project();
  const before = checkouts(sandboxId!).length;
  for (const [signal, code] of [["SIGINT", 130], ["SIGKILL", 137]] as const) {
    const { child, end } = await begin(["exec", "--", ...forever]);
    child.kill(signal);
    expect((await end()).code).toBe(code);
    await until(() => running() === 0);
    await until(() => checkouts(sandboxId!).length === before);
  }
}, 30_000);

test("holds its VM awake while it runs, and is named before the VM is put to sleep under it", async () => {
  const { name } = await project();
  const { end } = await begin(["exec", "--vm", name, "--", ...forever]);
  // No idle timer runs.
  expect((await project()).sleepsAt).toBeNull();
  const refused = await bridge.vb(["sleep", name]);
  expect(refused).toMatchObject({ out: "", code: 1 });
  expect(refused.err).toBe(`"${forever.join(" ")}" is still running on ${name}. Add --force to put it to sleep anyway.\n`);

  expect(await bridge.vb(["sleep", name, "--force"])).toMatchObject({ code: 0 });
  expect(await end()).toEqual({ code: 125, err: "The VM was put to sleep, so the command was stopped.\n" });
  // Stopped first, or it would go on once the VM wakes.
  expect(running()).toBe(0);

  expect(await bridge.vb(["exec", "--vm", name, "--", "pwd"])).toMatchObject({ out: `${bridge.vms.home("machine1")}/workspace\n`, code: 0 });
  expect((await project()).sleepsAt).toBeNumber();
}, 30_000);

test("runs without waiting for T3, and leaves a VM that can sleep when T3 fails", async () => {
  const { name } = await project();
  await bridge.vb(["sleep", name]);
  bridge.vms.faults.t3 = true;
  const answer = await exec("echo", "still works");
  bridge.vms.faults.t3 = false;
  expect(answer).toEqual({ out: "still works\n", err: "", code: 0 });
  const vm = await project();
  // What the idle sweep goes by for a VM that failed.
  expect(vm.lastConnectedAt!).toBeGreaterThan(vm.lastSleptAt!);
  expect(await bridge.vb(["sleep", name])).toMatchObject({ code: 0 });
}, 30_000);

test("--rm runs on a new VM and deletes it, however the command ends", async () => {
  const before = (await listed()).length;
  expect(await bridge.vb(["exec", "--rm", "--", "sh", "-c", "cat README.md; exit 3"], repository)).toEqual({ out: "main\n", err: "", code: 3 });
  const deleted = (count: number) => until(() => bridge.vms.events.filter((event) => event.startsWith("destroy")).length === count);
  await deleted(1);

  const { child, end } = await begin(["exec", "--rm", "--", ...forever]);
  child.kill("SIGINT");
  await end();
  await deleted(2);
  expect(running()).toBe(0);
  expect(await listed()).toHaveLength(before);
}, 30_000);

test("--rm in a repository kept separate runs on a VM without the shared variables", async () => {
  await bridge.dashboard("/env", { vars: { SHOP_KEY: "for-other-vms" } }, "PUT");
  const key = async () => (await bridge.vb(["exec", "--rm", "--", "sh", "-c", '. /workspace/.vmbridge/env; echo "key: $SHOP_KEY"'], repository)).out;
  expect(await key()).toBe("key: for-other-vms\n");
  bridge.settings.set("repoRules", [{ repo: "acme/app", provider: null, size: null, separate: { github: false, agent: null } }]);
  expect(await key()).toBe("key: \n");
  bridge.settings.set("repoRules", []);
}, 30_000);

test("passes on long output whole, and says when a provider dropped some", async () => {
  const { out, code } = await exec("seq", "1", "1000000");
  expect(code).toBe(0);
  expect(out).toBe(Array.from({ length: 1_000_000 }, (_, at) => `${at + 1}\n`).join(""));

  bridge.vms.faults.atOnce = true;
  const cut = await exec("seq", "1", "1000000");
  bridge.vms.faults.atOnce = false;
  expect(cut.code).toBe(0);
  expect(cut.err).toBe(`${out.length - cut.out.length} bytes of the output were lost: the VM's provider sent too much at once. Write long output to a file.\n`);
}, 30_000);

test("answers 125 for what VM Bridge could not run, and says why", async () => {
  const failures: [string[], string][] = [
    [["exec", "ls"], "Put the command after --, as in: vb exec -- bun test\n"],
    [["exec", "--rm", "--vm", "x", "--", "ls"], "--rm makes a VM of its own, so leave out --vm.\n"],
    [["exec", "--vm", "nobody", "--", "ls"], "There is no VM nobody. `vb ls` lists them.\n"],
    [["exec", "--", "ls"], "Run this inside a git repository, or name a VM with --vm.\n"],
  ];
  // Outside the repository.
  for (const [args, err] of failures) expect(await bridge.vb(args)).toEqual({ out: "", err, code: 125 });

  await bridge.vb(["sleep", (await project()).name]);
  bridge.settings.set("budget", { monthlyUsd: 0, stopAtLimit: true });
  const refused = await exec("echo", "never");
  bridge.settings.set("budget", { monthlyUsd: null, stopAtLimit: false });
  expect(refused).toMatchObject({ out: "", code: 125 });
  expect(refused.err).toStartWith("VM Bridge reached this month's budget");
}, 30_000);

// Last: it signs the terminal out.
test("a VM marked as not trusted ends its command, stays, and takes no command or wake again", async () => {
  const { child, end } = await begin(["exec", "--rm", "--", ...forever]);
  const { id, name, sandboxId } = (await listed()).find((vm) => vm.sandboxId === [...bridge.vms.running.values()].find(({ command }) => command.includes("sleep 300"))!.id)!;
  expect((await bridge.dashboard(`/vms/${id}/distrust`, {})).status).toBe(200);
  expect(await end()).toMatchObject({ code: 125 });
  child.kill();
  for (const command of [["exec", "--vm", name, "--", "true"], ["wake", name], ["cp", `${name}:README.md`, "."]]) {
    const { out, err, code } = await bridge.vb(command);
    expect({ out, err }).toEqual({ out: "", err: expect.stringContaining(`${name} is marked as not trusted`) });
    expect(code).not.toBe(0);
  }
  expect(await bridge.vb(["port", "5173", name])).toMatchObject({ out: "", code: 1 });
  // What it held is for the dashboard alone.
  expect(JSON.stringify(await listed())).not.toContain('"held"');
  // Made for that one command, it would have been deleted with it.
  await Bun.sleep(300);
  expect(bridge.vms.events).toContain(`sleep ${sandboxId}`);
  expect(bridge.vms.events).not.toContain(`destroy ${sandboxId}`);
  expect(bridge.vms.events).not.toContain(`wake ${sandboxId}`);

  expect((await bridge.dashboard(`/vms/${id}/trust`, {})).status).toBe(200);
  expect(bridge.db.all("SELECT action, subject FROM access_log WHERE action LIKE 'vm-%' ORDER BY id")).toEqual([
    { action: "vm-distrusted", subject: name },
    { action: "vm-trusted", subject: name },
  ]);
  expect(await bridge.vb(["exec", "--vm", name, "--", "echo", "back"])).toMatchObject({ out: "back\n", code: 0 });
  await bridge.dashboard(`/vms/${id}`, {}, "DELETE");
}, 30_000);

test("a removed device loses its command", async () => {
  const { end } = await begin(["exec", "--vm", (await project()).name, "--", ...forever]);
  const { id } = bridge.db.one<{ id: string }>("SELECT id FROM clients")!;
  expect((await bridge.dashboard(`/clients/${id}`, {}, "DELETE")).ok).toBe(true);
  expect(await end()).toEqual({ code: 125, err: "Device removed, so the command was stopped.\n" });
  expect(running()).toBe(0);
}, 30_000);
