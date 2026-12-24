import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sleepWhenDone } from "../src/gateway/sleep.ts";
import { saveEnvVars } from "../src/settings.ts";
import { fakeGitHub } from "./fake-github.ts";
import { cleanUp, expectWork, git, isProgram, journal, movingVm, save, sendMessage, until } from "./move-rig.ts";

afterEach(cleanUp);

test("a VM moves with its threads, unpushed work and sessions, and stays the same VM", async () => {
  const { bridge, cloud, vmId, name, machine, machinesOn } = await movingVm();
  const { moves, fleet, store, hub, usage } = bridge;
  const token = store.vm(vmId)!.t3Token;
  const steps: (string | undefined)[] = [];
  let duringCopy: unknown;
  fleet.on("changed", () => {
    const step = moves.status(vmId)?.step;
    if (steps.at(-1) !== step) steps.push(step);
  });
  bridge.life.before = async (asked) => {
    if (!isProgram("daytona run", "mover.mjs receive")(asked) || duringCopy) return;
    // While its files are copied, nothing starts on the old VM: a message waits, and a wake says why it cannot.
    duringCopy = [sendMessage(bridge, "sent during the move"), await fleet.ensure(vmId).catch((error: Error) => error.message), fleet.nextThreadVm("p1")];
    await expect(fleet.sleep(vmId)).rejects.toThrow("Cancel the move first");
    await expect(sleepWhenDone(bridge, vmId)).rejects.toThrow("Cancel the move first");
    await expect(fleet.restartNow(vmId)).rejects.toThrow("not awake");
    expect([await fleet.portPreview(vmId, 3000), await fleet.t3Log(vmId)]).toEqual([null, null]);
    await expect(hub.deleteVm(vmId)).rejects.toThrow("Cancel the move first");
  };

  await moves.start(vmId, { provider: "daytona" });
  await moves.settled();

  expect(steps).toEqual([undefined, "preparing", "stopping", "copying", "checking", "switching", undefined].slice(steps[0] === undefined ? 0 : 1));
  expect(duringCopy).toEqual([true, `${name} is moving to Daytona. Try again once it is there.`, vmId]);
  const [moved] = machinesOn("daytona");
  expectWork(moved!);
  // The same VM to T3 clients: its ID, name, threads, project and T3 session, now on Daytona.
  expect(store.vm(vmId)).toMatchObject({ name, provider: "daytona", state: "ready", sandboxId: moved!.id, t3Token: token, opencodePassword: "opencode password" });
  expect(store.project("p1")?.vms).toEqual([{ vmId, checkoutPath: "/workspace/app" }]);
  expect(store.threadVms(["t1", "t2", "t3"])).toEqual(new Map(["t1", "t2", "t3"].map((id) => [id, vmId])));
  expect(hub.shell().threads?.map((thread) => thread.id)).toEqual(["t1", "t2"]);
  // The message sent meanwhile ran once, on the new machine.
  await until(() => journal(moved!).includes("message sent during the move"), "the held message");
  expect(journal(machine)).toEqual(["start", "stop"]);

  // The old VM is asleep with everything on it, and nothing can wake it.
  const old = store.vms().find((vm) => vm.id !== vmId)!;
  expect(old).toMatchObject({ name: `${name} (old)`, provider: "boxd", state: "sleeping", sandboxId: machine.id, movedTo: vmId });
  expect(machine.state).toBe("paused");
  expectWork(machine);
  await expect(fleet.ensure(old.id)).rejects.toThrow("stays asleep until you delete it");
  expect(() => fleet.checkWake(old.id)).toThrow("stays asleep until you delete it");
  // Both cost money until then, each at its own provider.
  usage.sync();
  const report = usage.report(0, Date.now() + 1_000, Date.now() + 1_000);
  expect(report.vms.map((vm) => [vm.vmId, vm.provider]).sort()).toEqual([[vmId, "daytona"], [old.id, "boxd"]].sort());
  // With the VM that has the work gone, the old one is the only copy left, and can be used again.
  await fleet.destroy(vmId);
  expect(store.vms().map((vm) => [vm.id, vm.movedTo])).toEqual([[old.id, null]]);
  await fleet.ensure(old.id);
  expect(store.vm(old.id)?.state).toBe("ready");
  await fleet.destroy(old.id);
  expect(cloud.machines.size).toBe(0);
}, 60_000);

test("a move between CPU types leaves out built packages, says so, and works from a provider that keeps checkpoints", async () => {
  const { bridge, cloud, vmId, machinesOn } = await movingVm("railway");
  const { moves, store, fleet } = bridge;
  cloud.cpus.daytona = "aarch64";
  // The new VM comes with a browser for its own CPU, which the old one has none of.
  let browser = "";
  bridge.life.before = async (asked) => {
    const [filled] = machinesOn("daytona");
    if (filled && asked.what === "daytona run") save((browser ||= filled.path("workspace/.vmbridge/t3/tools/browser/arm64/run")), "for this CPU");
  };
  // Asleep, it is woken for the move.
  await fleet.sleep(vmId);
  expect(cloud.machines.size).toBe(0);
  await moves.start(vmId, { provider: "daytona", size: "4x8" });
  await moves.settled();

  const [moved] = machinesOn("daytona");
  expectWork(moved!);
  expect(existsSync(moved!.path("workspace/app/node_modules"))).toBe(false);
  expect(readFileSync(browser, "utf8")).toBe("for this CPU");
  expect(readdirSync(moved!.path("workspace/.vmbridge")).filter((name) => name.startsWith("before-"))).toEqual([]);
  expect(moves.status(vmId)).toMatchObject({ step: "done", note: expect.stringContaining("Install the packages in app again") });
  expect(store.vm(vmId)).toMatchObject({ provider: "daytona", size: "4x8", state: "ready" });
  // Railway deletes a sleeping VM's sandbox. Its checkpoint now belongs to the old VM, and is all that is kept there.
  const old = store.vms().find((vm) => vm.id !== vmId)!;
  expect(old).toMatchObject({ provider: "railway", state: "sleeping", movedTo: vmId });
  expect([...cloud.checkpoints.keys()]).toEqual([old.checkpoint!]);
  await moves.dismiss(vmId);
  expect(moves.status(vmId)).toBeNull();
}, 60_000);

test("an instance of the user's keeps what is on it: their files refuse the move, and an earlier VM's data is put aside", async () => {
  const { bridge, vmId, machinesOn } = await movingVm();
  const { moves, store } = bridge;
  let theirs = true;
  const used = new Set<string>();
  bridge.life.before = async (asked) => {
    const [instance] = machinesOn("aws");
    if (!instance || used.has(instance.id)) return;
    used.add(instance.id);
    save(instance.path("workspace/.vmbridge/claude/projects/earlier.jsonl"), "an earlier VM's session");
    save(instance.path("home/.local/share/opencode/opencode.db"), "an earlier VM's OpenCode");
    if (theirs) save(instance.path("workspace/website/index.html"), "theirs");
  };
  await moves.start(vmId, { provider: "aws" });
  await moves.settled();
  expect(moves.status(vmId)?.note).toStartWith("The machine on AWS already has files in /workspace: website. Move or delete them there first.");

  theirs = false;
  await moves.start(vmId, { provider: "aws" });
  await moves.settled();
  expect(store.vm(vmId)).toMatchObject({ provider: "aws", state: "ready" });
  const [instance] = machinesOn("aws");
  expectWork(instance!);
  const [aside] = readdirSync(instance!.path("workspace/.vmbridge")).filter((name) => name.startsWith("before-"));
  expect(readFileSync(instance!.path(`workspace/.vmbridge/${aside}/claude/projects/earlier.jsonl`), "utf8")).toBe("an earlier VM's session");
  expect(readFileSync(instance!.path(`home/.local/share/opencode.${aside}/opencode.db`), "utf8")).toBe("an earlier VM's OpenCode");
}, 60_000);

test("a VM with an agent at work is refused, and one that starts working before the copy is waited for", async () => {
  const { bridge, vmId, name, machine, machinesOn } = await movingVm();
  const { moves, hub, store, fleet } = bridge;
  const statePath = machine.path("workspace/.vmbridge/t3/userdata/state.json");
  const work = (status: string) => {
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { threads: { status: string }[] };
    state.threads[0]!.status = status;
    save(statePath, JSON.stringify(state));
  };
  const threads = hub.vmThreads.bind(hub);
  hub.vmThreads = (id) => threads(id).map((thread) => (thread.id === "t1" ? { ...thread, status: "running" } : thread));
  await expect(moves.start(vmId, { provider: "daytona" })).rejects.toThrow(`An agent is working in "Fix login" on ${name}.`);
  hub.vmThreads = threads;
  expect([store.move(vmId), machinesOn("daytona").length]).toEqual([null, 0]);

  // It starts while the new VM is set up: the old one stays in use until the agent is done.
  bridge.life.before = async (asked) => void (isProgram("daytona run", "setup.sh")(asked) && work("running"));
  await moves.start(vmId, { provider: "daytona" });
  await until(() => moves.status(vmId)?.step === "waiting", "the move to wait");
  await Bun.sleep(300);
  expect([moves.status(vmId)?.step, fleet.backend(vmId)?.open, journal(machine)]).toEqual(["waiting", true, ["start"]]);
  bridge.life.before = async () => {};
  work("idle");
  await moves.settled();
  expect(store.vm(vmId)?.provider).toBe("daytona");
}, 60_000);

test("a command from vb exec holds the move back, and none starts on the old VM after", async () => {
  const { bridge, vmId, name, machine } = await movingVm();
  const { moves, commands, store } = bridge;
  const exec = (command: string[]) =>
    commands
      .fetch(new Request("http://bridge", { method: "POST", body: JSON.stringify({ command, vm: vmId }) }), new AbortController().signal, () => {})
      .then((response) => response.text());
  const first = exec(["sh", "-c", "sleep 2; echo done > /workspace/app/new.txt"]);
  await until(() => commands.on(vmId).length > 0, "the command");
  await expect(moves.start(vmId, { provider: "daytona" })).rejects.toThrow(`${name} is running sh -c`);
  expect(await first).toContain('"exit":0');

  let second = "";
  bridge.life.before = async (asked) => {
    if (isProgram("daytona run", "mover.mjs receive")(asked)) second ||= await exec(["touch", "/workspace/app/too-late"]);
  };
  await moves.start(vmId, { provider: "daytona" });
  await moves.settled();
  expect(second).toContain("is moving to Daytona");
  expect(store.vm(vmId)?.provider).toBe("daytona");
  expect(existsSync(machine.path("workspace/app/too-late"))).toBe(false);
}, 60_000);

test("what cannot move whole is refused before a VM is made or an agent stopped", async () => {
  const { bridge, vmId, name, machine, machinesOn } = await movingVm();
  const { moves, settings, store } = bridge;
  await expect(moves.start(vmId, { provider: "boxd" })).rejects.toThrow(`${name} is on boxd already.`);
  await expect(moves.start(vmId, { provider: "e2b" })).rejects.toThrow("Add E2B in Accounts first.");
  await expect(moves.start(vmId, { provider: "daytona", size: "9x9" })).rejects.toThrow("has no 9x9 size");
  settings.set("temporaryVms", { [vmId]: Date.now() + 60_000 });
  await expect(moves.start(vmId, { provider: "daytona" })).rejects.toThrow("was made for one command");
  settings.set("temporaryVms", {});

  // A worktree outside /workspace would stay behind without a word.
  const outside = machine.path("home/hotfix");
  Bun.spawnSync(["git", "worktree", "add", "-q", "-b", "hotfix", outside], { cwd: machine.path("workspace/app") });
  await moves.start(vmId, { provider: "daytona" });
  await moves.settled();
  expect(moves.status(vmId)).toMatchObject({ step: "failed", note: expect.stringContaining(`${outside} would stay behind`) });
  expect([machinesOn("daytona").length, journal(machine), store.vm(vmId)?.state]).toEqual([0, ["start"], "ready"]);
  // Tried again once that is put right.
  Bun.spawnSync(["git", "worktree", "remove", "--force", outside], { cwd: machine.path("workspace/app") });
  await moves.start(vmId, { provider: "daytona" });
  await moves.settled();
  expect(store.vm(vmId)?.provider).toBe("daytona");
}, 60_000);

test("webhooks and the checks that run on their own leave the old VM alone, and an old VM its provider wakes sleeps again", async () => {
  const { bridge, vmId, machine, machinesOn } = await movingVm();
  const { moves, fleet, hub, store } = bridge;
  await until(() => hub.webhooksOnVms().length === 1, "the webhook automation");
  // As far on as if each check had waited for its next look.
  const later = () => Date.now() + 60 * 60_000;
  let answer = 0;
  bridge.life.before = async (asked) => {
    if (!isProgram("daytona run", "mover.mjs receive")(asked) || answer) return;
    const path = "/api/hooks/h1/secret";
    answer = (await hub.webhooks.receive(new Request(`http://bridge${path}`, { method: "POST", body: "{}" }), path, {})).status;
    await Promise.all([hub.webhooks.deliverWaiting(), fleet.watchRunning(later()), fleet.watchMachines(later()), hub.sweep(later())]);
    fleet.retryWaiting(later());
  };
  await moves.start(vmId, { provider: "daytona" });
  await moves.settled();
  expect(answer).toBe(202);
  const [moved] = machinesOn("daytona");
  await until(() => journal(moved!).includes("webhook h1"), "the webhook on the new VM");
  expect(journal(moved!).filter((line) => line === "webhook h1")).toHaveLength(1);
  expect(journal(machine)).toEqual(["start", "stop"]);

  const old = store.vms().find((vm) => vm.movedTo === vmId)!;
  machine.state = "running";
  await fleet.watchRunning(later());
  await until(() => machine.state === "paused", "the old VM to sleep again");
  expect(store.vm(old.id)?.state).toBe("sleeping");
  expect(journal(machine)).toEqual(["start", "stop"]);
}, 60_000);

test("what the user set on the VM stays with it, and the idle sweep leaves it to its move until then", async () => {
  const { bridge, vmId, machine, machinesOn } = await movingVm();
  const { moves, fleet, hub, store, settings } = bridge;
  fleet.rename(vmId, "My VM");
  store.updateVm(vmId, { sleepWhenDone: true });
  // A newer T3 came out, which the idle sweep would install on the old VM just before it sleeps.
  settings.set("t3Version", "1.0.1");
  await fleet.checkT3();
  expect(fleet.t3Update(store.vm(vmId)!)?.version).toBe("1.0.1");
  const installed = new Set<string>();
  let swept = false;
  bridge.life.before = async (asked) => {
    if (asked.text.includes("1.0.1")) installed.add(asked.what);
    if (swept || !isProgram("daytona run", "setup.sh")(asked)) return;
    swept = true;
    await hub.sweep(Date.now() + 60 * 60_000);
  };
  await moves.start(vmId, { provider: "daytona" });
  await moves.settled();
  expect(moves.status(vmId)).toBeNull();
  expect([swept, [...installed], journal(machine)]).toEqual([true, ["daytona run"], ["start", "stop"]]);
  expect(store.vm(vmId)).toMatchObject({ name: "My VM", named: true, sleepWhenDone: true, provider: "daytona", state: "ready" });
  expect(store.vms().find((vm) => vm.movedTo === vmId)).toMatchObject({ name: "My VM (old)", named: false, sleepWhenDone: false });
  // Nothing runs on it, so now it sleeps as it was asked to, on its new machine.
  await hub.sweep();
  expect(store.vm(vmId)).toMatchObject({ state: "sleeping", sleepWhenDone: false });
  expect(machinesOn("daytona")[0]!.state).toBe("stopped");
}, 60_000);

test("a move waits for a new checkout's other branches, and those that would not come are fetched on the new VM", async () => {
  const { bridge, vmId, machine, machinesOn } = await movingVm();
  const { moves, fleet, store } = bridge;
  const app = machine.path("workspace/app");
  const partial = (at: string) => existsSync(join(at, ".git/vmbridge-partial"));
  const origin = join(machine.home, "../origin.git");
  git(app, "clone", "-q", "--bare", ".", origin);
  git(app, "remote", "add", "origin", origin);
  save(join(app, ".git/vmbridge-partial"), "");

  // Still on its way when the move is asked for, then lost.
  git(app, "config", "remote.origin.uploadpack", "sleep 1; false");
  await fleet.restartNow(vmId);
  expect(fleet.partialClone(vmId, "/workspace/app")).toBe(true);
  const seen: (string | undefined)[] = [];
  fleet.on("changed", () => void seen.push(moves.status(vmId)?.step));
  bridge.life.before = async (asked) => {
    if (isProgram("boxd run", "would not stop")(asked)) git(app, "config", "--unset", "remote.origin.uploadpack");
  };
  await moves.start(vmId, { provider: "daytona" });
  await moves.settled();
  expect(seen).toContain("waiting");
  expect(store.vm(vmId)).toMatchObject({ provider: "daytona", state: "ready" });
  const moved = machinesOn("daytona")[0]!.path("workspace/app");
  await until(() => !partial(moved), "the other branches on the new VM");
  expect(git(moved, "branch", "-r").trim().split(/\s*\n\s*/)).toContain("origin/fix");
  await until(() => !fleet.partialClone(vmId, "/workspace/app"), "the fetch to be noted");
  expect([partial(app), git(app, "branch", "-r")]).toEqual([true, ""]);
}, 60_000);

test("with a GitHub App, the new VM has a token for the VM's repositories before T3 starts there, and it ends with the VM's trust", async () => {
  const { bridge, vmId, machine, machinesOn } = await movingVm();
  const { moves, fleet, store } = bridge;
  const realFetch = globalThis.fetch;
  const github = fakeGitHub();
  globalThis.fetch = github.fetch(realFetch);
  try {
    store.insertProject({ id: "p2", url: "https://github.com/octocat/app.git", branch: null, title: "octocat-app", createdAt: 2 });
    store.addProjectVm("p2", vmId);
    const { action } = fleet.githubApps.start("http://a", null);
    await fleet.githubApps.finish(github.create(), new URL(action).searchParams.get("state")!);
    github.install("octocat", "octocat/app");
    await fleet.checkGitHubApps();
    await fleet.shareCredentials();
    // Left by the old machine, so only a token of its own can be on the new one.
    save(machine.path("workspace/.vmbridge/git-credentials"), "octocat\tx-access-token\tghs_of_the_old_machine\n");
    const tokenOn = (at: typeof machine) => readFileSync(at.path("workspace/.vmbridge/git-credentials"), "utf8").trim().split("\t")[2]!;
    let atStart: string | undefined;
    bridge.life.before = async (asked) => void (asked.what === "daytona start" && (atStart ??= tokenOn(machinesOn("daytona")[0]!)));
    await moves.start(vmId, { provider: "daytona" });
    await moves.settled();
    expect(github.covers(atStart!)).toEqual(["octocat/app"]);
    const now = tokenOn(machinesOn("daytona")[0]!);
    expect(github.covers(now)).toEqual(["octocat/app"]);
    await fleet.distrust(vmId);
    await until(() => github.covers(atStart!) === null && github.covers(now) === null, "the tokens to end");
  } finally {
    globalThis.fetch = realFetch;
  }
}, 60_000);

test("a VM kept to one repository stays so: with its limited internet and only its own sign-ins, on providers that can, and with its tools", async () => {
  const { bridge, vmId, name, machine, machinesOn } = await movingVm();
  const { moves, settings, secrets, store } = bridge;
  settings.set("providers", [...settings.get("providers"), "e2b"]);
  saveEnvVars(secrets, { SHOP_KEY: "for-every-other-vm" });
  const setupScript = 'echo ran >> "$HOME/tool"';
  settings.set("repoRules", [{ repo: "acme/shop", provider: null, size: null, separate: { github: false, agent: null }, limitInternet: { hosts: ["shop.example.com"] }, setupScript }]);
  store.insertProject({ id: "p2", url: "https://github.com/acme/shop", branch: null, title: "shop", createdAt: 2 });
  store.addProjectVm("p2", vmId);
  store.setCheckout("p2", vmId, "/workspace/app");
  const own = { repo: "acme/shop", separate: { github: false, agent: null }, internet: { hosts: ["github.com", "shop.example.com"], added: ["shop.example.com"] } };
  store.db.run("UPDATE vms SET own = ? WHERE id = ?", JSON.stringify(own), vmId);
  // The old machine ran it, and has another CPU's program for an agent.
  save(machine.path("workspace/.vmbridge/init/done-there/done"), "yes");
  save(machine.path("workspace/.vmbridge/pi-cli/vmbridge-version"), "1");

  await expect(moves.start(vmId, { provider: "daytona" })).rejects.toThrow("acme/shop has limited internet access, which Daytona cannot do.");
  await expect(moves.start(vmId, { provider: "aws" })).rejects.toThrow("acme/shop is kept separate");
  expect([machinesOn("daytona"), machinesOn("aws")]).toEqual([[], []]);

  // A provider that drops the limit gets no sign-ins and none of the files.
  let given = false;
  bridge.life.before = async (asked) => {
    const [made] = machinesOn("e2b");
    if (made) made.hosts = undefined;
    given ||= asked.what === "e2b write" || asked.what === "e2b run";
  };
  await moves.start(vmId, { provider: "e2b" });
  await moves.settled();
  expect(moves.status(vmId)?.note).toStartWith("E2B does not confirm this VM's limited internet access");
  expect([given, store.vm(vmId)?.provider]).toEqual([false, "boxd"]);
  await until(() => !machinesOn("e2b").length, "the copy to go");

  bridge.life.before = async () => {};
  await moves.start(vmId, { provider: "e2b" });
  await moves.settled();
  const [moved] = machinesOn("e2b");
  expectWork(moved!);
  expect(moved!.hosts).toEqual(own.internet.hosts);
  expect(readFileSync(moved!.path("workspace/.vmbridge/env"), "utf8")).not.toContain("SHOP_KEY");
  expect(readFileSync(moved!.path("home/tool"), "utf8")).toBe("ran\n");
  expect([existsSync(moved!.path("workspace/.vmbridge/init/done-there")), existsSync(moved!.path("workspace/.vmbridge/pi-cli"))]).toEqual([false, false]);
  // The old VM still has the repository's files, so it is kept to it as well.
  const old = store.vms().find((vm) => vm.movedTo === vmId)!;
  expect([store.vm(vmId), old].map((vm) => vm?.own)).toEqual([own, own]);
  expect(old.name).toBe(`${name} (old)`);
}, 90_000);
