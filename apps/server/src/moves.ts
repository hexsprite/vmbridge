// "Move to another provider": a VM's threads, repositories and files go to a new VM elsewhere.
//
// The VM stays the same VM to everyone. A second VM is made and filled, and once everything on it is checked, the two
// exchange machines in one database write (`Store.swapMachines`). Threads, projects, held messages, links and the paths
// T3 clients know all name the VM, so none of them change. The other VM then has the old machine, which is put to sleep
// and kept until the user deletes it.
//
// Nothing runs on both machines: T3 and all it started stop on the old one before the copy, and on the new one before
// the old one is used again. Each step is saved before it starts, so whatever ends a move before the exchange, a
// failure, a cancel or a restart of VM Bridge, is put right the same way (`undo`), from what is saved.
import type { ProviderId, VmMove, VmSize } from "@vmbridge/contracts";
import { message, NotTrusted, type Fleet } from "./fleet.ts";
import type { Commands } from "./gateway/exec.ts";
import type { Hub } from "./gateway/hub.ts";
import { isWorking, str, threadsOf, type Row, type Shell } from "./gateway/types.ts";
import { providers, type Box } from "./providers/index.ts";
import { sleep } from "./runtime.ts";
import type { MoveRow, Store, VmRow } from "./store.ts";
import type { Traffic } from "./traffic.ts";
import { Backend, TokenRejected } from "./vm/backend.ts";
import { copyFolder, scanFolder, stopMover, type Folder } from "./vm/mover.ts";
import { fixWorktreeLinks } from "./vm/opencode.ts";
import { checkoutRoot, quote, root, runProgram, startT3, t3Port } from "./vm/runtime.ts";

/** Asked for something that cannot be done now. The message says why. */
export class MoveRefused extends Error {}

/**
 * What each machine has its own of, by its folder in VM Bridge's: what is installed there, for its own CPU, and what VM
 * Bridge writes on every connect. The rest is work and is copied, such as OpenCode's data and password.
 */
const installed: Record<string, string[]> = {
  ".": [
    ...["node", "npm", "npm-cache", "gh", "t3-home", "env", "gitconfig", "git-credentials", "github-owners", "github-bin", "setup.sh", "start-t3.sh", "setup-stamp"],
    // Which setup scripts ran, and the agents in terminals, which their next start installs.
    ...["init", "pi-cli", "grok-cli", "droid-cli"],
  ],
  opencode: ["cli", "npm-cache", "cli.lock", "install.log", "server.log", "server.pid"],
  // T3's browser.
  t3: ["tools"],
};
/** What T3 on the old machine noted about its own process. */
const t3Process = ["credentials", "version", "userdata/server-runtime.json"];

/** Where T3's own OpenCode agent keeps its sessions, in the home folder. Its logs and tools stay behind. */
const openCodeHome = ".local/share/opencode";

/** Room the new disk must have beside what is copied. */
const spareBytes = 2 * 1024 ** 3;
/** How long a move waits for agents that started working after it was asked for. */
const idleWaitMs = 30 * 60_000;
const keepAliveMs = 60_000;

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const names = new Intl.ListFormat("en", { type: "conjunction" });
/** The first few, and how many more there are. */
const some = (list: string[]) => names.format(list.length > 4 ? [...list.slice(0, 3), `${list.length - 3} more`] : list);

/**
 * Ends every program T3, OpenCode and shells on the VM started, themselves too, and waits until they are gone. They all
 * have a variable only VM Bridge's env file sets, which tells them from the provider's own programs.
 */
const stopScript = `const fs = require("fs");
const marker = "T3CODE_HOME=" + process.argv[1];
const parent = (pid) => { try { return Number(fs.readFileSync("/proc/" + pid + "/stat", "latin1").split(") ").pop().split(" ")[1]); } catch { return 0; } };
const own = new Set();
for (let pid = process.pid; pid > 1; pid = parent(pid)) own.add(pid);
const running = () => fs.readdirSync("/proc").filter((pid) => {
  if (!/^\\d+$/.test(pid) || own.has(Number(pid))) return false;
  try { return fs.readFileSync("/proc/" + pid + "/environ", "latin1").split("\\0").includes(marker); } catch { return false; }
});
const end = async (signal, tries) => {
  for (let left = running(); left.length; left = running()) {
    if (!tries--) return left;
    for (const pid of left) try { process.kill(Number(pid), signal); } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return [];
};
(async () => {
  await end("SIGTERM", 50);
  const left = await end("SIGKILL", 25);
  if (!left.length) return;
  console.error("These programs would not stop: " + left.join(", "));
  process.exit(1);
})();`;

async function stopPrograms(box: Box) {
  // Through the provider first, so its record of T3 says it was stopped.
  await box.process("t3").stop().catch(() => {});
  await runProgram(box, `. ${root}/env\nnode -e ${quote(stopScript)} ${quote(`${root}/t3-home`)}`, "Stopping what runs on the VM", 60_000);
}

/** A checkout or one of its worktrees, as Git sees it. */
interface Tree {
  /** The checkout, and this folder of it: relative to /workspace, or absolute when it is elsewhere. */
  repo: string;
  path: string;
  /** Commit, branch and a checksum of `git status`, uncommitted and untracked files included. */
  state: string;
}

/** Reads every worktree of these checkouts, writing nothing. `mend` first points Git's links at where they are now. */
async function readTrees(box: Box, folders: string[], mend: Tree[] = []): Promise<Tree[]> {
  const at = (path: string) => quote(path.startsWith(".") ? `${checkoutRoot}${path.slice(1)}` : path);
  const output = await runProgram(
    box,
    `real="$(cd ${checkoutRoot} && pwd -P)"
shown() { case "$1" in "$real"/*) printf '.%s' "\${1#"$real"}" ;; *) printf %s "$1" ;; esac; }
${mend.map(({ repo, path }) => fixWorktreeLinks(at(repo), at(path))).join("\n")}
export GIT_OPTIONAL_LOCKS=0
for folder in ${folders.map(quote).join(" ")}; do
  [ -d "$folder" ] || continue
  repo="$(cd "$folder" && pwd -P)"
  if [ ! -e "$repo/.git" ]; then printf '%s\\t%s\\tplain folder\\n' "$(shown "$repo")" "$(shown "$repo")"; continue; fi
  { git -C "$repo" worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r tree; do
    [ -d "$tree" ] || continue
    commit="$(git -C "$tree" rev-parse HEAD 2>/dev/null || true)"
    branch="$(git -C "$tree" symbolic-ref -q HEAD || true)"
    status="$(git -C "$tree" status --porcelain -z --untracked-files=all 2>&1 | sha256sum | cut -c1-32)"
    printf '%s\\t%s\\t%s %s %s\\n' "$(shown "$repo")" "$(shown "$tree")" "$commit" "$branch" "$status"
  done; } || printf '%s\\t%s\\tunreadable\\n' "$(shown "$repo")" "$(shown "$repo")"
done`,
    "Reading the repositories",
    10 * 60_000,
  );
  return output.split("\n").flatMap((line) => {
    const [repo, path, state] = line.split("\t");
    return repo && path && state ? [{ repo, path, state }] : [];
  });
}

/** The folders of a VM's projects: those VM Bridge cloned, and those only its T3 knows. */
const projectFolders = (store: Store, vmId: string, shell: Shell) => [
  ...new Set([
    ...store.projects().flatMap((project) => project.vms.flatMap((entry) => (entry.vmId === vmId && entry.checkoutPath ? [entry.checkoutPath] : []))),
    ...(shell.projects ?? []).flatMap((project) => str(project.workspaceRoot) ?? []),
  ]),
];

const idsOf = (rows: Row[] | undefined) => (rows ?? []).map((row) => row.id);

export class Moves {
  /** The one move running now: each fills VM Bridge's memory with parts of the copy, so they take turns. */
  private running?: { vmId: string; abort: AbortController; done: Promise<void> };
  private copied: VmMove["copied"] = null;
  private stopping = false;

  /** Pauses between tries to delete a half filled VM. */
  deletePausesMs = [2_000, 10_000];
  /** Between looks at whether the agents on the VM are done. */
  idlePollMs = 5_000;

  constructor(
    private readonly store: Store,
    private readonly fleet: Fleet,
    private readonly hub: Hub,
    private readonly traffic: Traffic,
    private readonly commands: Pick<Commands, "on">,
  ) {}

  /** What the dashboard shows of a VM's move. */
  status(vmId: string): VmMove | null {
    const move = this.store.move(vmId);
    if (!move) return null;
    const { provider, step, note } = move;
    return { provider, providerLabel: providers[provider].label, step, note, copied: step === "copying" && this.running?.vmId === vmId ? this.copied : null };
  }

  /** Where the work of an old VM is now, such as "vm-3f2a1c on Daytona". */
  leftFor({ movedTo }: VmRow) {
    const vm = movedTo && this.store.vmLabel(movedTo);
    return vm ? `${vm.name} on ${providers[vm.provider].label}` : null;
  }

  /** The name of the VM whose move is filling this one. */
  filledFrom(vmId: string) {
    const move = this.store.moveWith(vmId);
    return move?.newVmId === vmId ? (this.store.vmLabel(move.vmId)?.name ?? null) : null;
  }

  /**
   * The VM, or throws why it may not move at all, wherever to. Asked as a move starts, and again just before the VM's
   * files leave it, as a move can wait half an hour for its agents.
   */
  private movable(vmId: string): VmRow {
    const vm = this.store.vm(vmId);
    if (!vm?.sandboxId || vm.state === "gone") throw new MoveRefused("This VM has nothing to move.");
    if (this.fleet.temporary(vmId)) throw new MoveRefused(`${vm.name} was made for one command and goes after it.`);
    if (vm.distrustedAt !== null) throw new MoveRefused(new NotTrusted(vm.name).message);
    if (vm.movedTo) throw new MoveRefused(`${vm.name} already moved. Move the VM that has its work now.`);
    return vm;
  }

  /** Starts moving a VM. Throws `MoveRefused` when it cannot move now, before anything changed. */
  async start(vmId: string, target: { provider: ProviderId; size?: VmSize }) {
    const vm = this.movable(vmId);
    if (target.provider === vm.provider) throw new MoveRefused(`${vm.name} is on ${providers[vm.provider].label} already.`);
    if (this.running) throw new MoveRefused(`${this.store.vm(this.running.vmId)?.name} is moving now. Wait until it is done.`);
    const leftover = this.store.move(vmId)?.newVmId;
    if (leftover) throw new MoveRefused(`Delete ${this.store.vm(leftover)?.name} first. It holds the unfinished copy of the last try.`);
    let size: VmSize;
    try {
      size = this.fleet.checkCreate(target.provider, target.size, vm.own);
    } catch (error) {
      throw new MoveRefused(message(error));
    }
    const abort = new AbortController();
    const running = { vmId, abort, done: Promise.resolve() };
    // Before the first wait, so two requests cannot both start one.
    this.running = running;
    try {
      const busy = this.fleet.backend(vmId) && (await this.busyWith(vm));
      if (busy) throw new MoveRefused(`${busy} Wait until it is done, or stop it, and move ${vm.name} then.`);
      this.store.insertMove({ vmId, provider: target.provider, size, step: "preparing" });
    } catch (error) {
      this.running = undefined;
      throw error;
    }
    this.traffic.record({ kind: "system", operation: `Moving VM to ${providers[target.provider].label}`, vmId });
    this.fleet.emit("changed");
    running.done = this.run(vmId, abort.signal)
      .catch((error: unknown) => this.undo(vmId, abort.signal.aborted ? null : message(error)))
      .catch((error: unknown) => this.failed("undo the move", error, vmId))
      .finally(() => {
        this.running = undefined;
        this.fleet.emit("changed");
      });
  }

  /** Cancels a running move, which puts everything back, or forgets how the last one ended. */
  async dismiss(vmId: string) {
    const move = this.store.move(vmId);
    if (!move) return;
    if (move.step === "switching") throw new MoveRefused("The VM has already moved.");
    if (this.running?.vmId === vmId) {
      this.running.abort.abort(new Error("Cancelled."));
      return;
    }
    if (move.newVmId && !(await this.discard(move.newVmId))) throw new MoveRefused(`Delete ${this.store.vm(move.newVmId)?.name} first. It holds the unfinished copy.`);
    this.store.deleteMove(vmId);
    this.fleet.emit("changed");
  }

  /** Resolves once the running move ended, however it did. */
  settled() {
    return this.running?.done ?? Promise.resolve();
  }

  /** After VM Bridge starts: puts right what a stop in the middle of a move left. */
  async resume() {
    const unfinished = this.store.moves().map(async ({ vmId, newVmId, step }) => {
      if (step === "switching") await this.finish(vmId);
      else if (step !== "failed" && step !== "done") await this.undo(vmId, "VM Bridge restarted in the middle of it.");
      else if (newVmId) await this.discard(newVmId);
    });
    // An old VM whose sleep never finished, whichever move left it.
    const awake = this.store.vms().filter((vm) => vm.movedTo && vm.state !== "sleeping" && this.store.move(vm.movedTo)?.step !== "switching");
    const outcomes = await Promise.allSettled([...unfinished, ...awake.map((vm) => this.fleet.sleep(vm.id))]);
    for (const outcome of outcomes) if (outcome.status === "rejected") this.failed("put right an unfinished move", outcome.reason);
  }

  /** As VM Bridge stops: ends a running move, leaving neither VM awake if there is time. */
  async stop(timeoutMs: number) {
    if (!this.running) return;
    this.stopping = true;
    this.running.abort.abort(new Error("VM Bridge is stopping."));
    await Promise.race([this.running.done, sleep(timeoutMs)]);
  }

  private step(vmId: string, step: MoveRow["step"]) {
    this.store.updateMove(vmId, { step });
    this.fleet.emit("changed");
  }

  private failed(operation: string, error: unknown, vmId?: string) {
    this.traffic.record({ kind: "system", operation, vmId, status: "error", reason: message(error) });
  }

  /** A VM's machine, whether or not this VM Bridge made or woke it. Never one the user does not trust, not even to tidy up there. */
  private async machine(vmId: string): Promise<Box> {
    const vm = this.store.vm(vmId);
    if (!vm?.sandboxId) throw new Error("The VM has no machine.");
    if (vm.distrustedAt !== null) throw new NotTrusted(vm.name);
    return this.fleet.driver(vm.provider).connect(vm.sandboxId);
  }

  /** What runs on an awake VM, as a sentence. Null: nothing. */
  private async busyWith(vm: VmRow) {
    const working = this.hub.vmThreads(vm.id).find(isWorking);
    if (working) return `An agent is working in "${str(working.title) ?? "Untitled"}" on ${vm.name}.`;
    const [command] = this.commands.on(vm.id);
    if (command) return `${vm.name} is running ${command}.`;
    return (await this.fleet.openCodeBusy(vm.id)) ? `An agent is working on ${vm.name}.` : null;
  }

  private async run(vmId: string, signal: AbortSignal) {
    const { provider, size } = this.store.move(vmId)!;
    const label = providers[provider].label;

    // The VM stays in use until its new machine is ready. What can be told to go wrong is found before anything is paid for.
    const before = await this.fleet.ensure(vmId);
    signal.throwIfAborted();
    const vm = this.store.vm(vmId)!;
    const inUse = await this.machine(vmId);
    const skip = [
      "lost+found",
      ...Object.entries(installed).flatMap(([folder, list]) => list.map((name) => `.vmbridge/${folder === "." ? "" : `${folder}/`}${name}`)),
      ...t3Process.map((name) => `.vmbridge/t3/${name}`),
    ];
    const [scan, listed] = await Promise.all([scanFolder(inUse, { path: checkoutRoot, skip }, signal), before.json<Shell>("/api/orchestration/shell")]);
    const [unreadable] = scan.unreadable;
    if (unreadable) {
      const path = `${checkoutRoot}/${unreadable}`;
      throw new Error(`VM Bridge may not read ${path}, which another user on the VM owns. Run sudo chown -R "$(id -un)" ${quote(path)} on ${vm.name}, then move it.`);
    }
    const outside = (await readTrees(inUse, projectFolders(this.store, vmId, listed))).filter(({ path }) => path.startsWith("/"));
    if (outside.length) throw new Error(`${some(outside.map(({ path }) => path))} would stay behind, as only ${checkoutRoot} moves. Move it into ${checkoutRoot} first.`);
    await stopMover(inUse);

    const made = await this.fleet.create({ provider, size, own: vm.own, discardOnError: true, signal, recorded: (id) => this.store.updateMove(vmId, { newVmId: id }) });
    const target = this.fleet.fill(made.id);
    const alive = setInterval(() => {
      for (const id of [vmId, made.id]) {
        const owner = this.store.vm(id);
        if (owner?.sandboxId) void this.machine(id).then((box) => this.fleet.driver(owner.provider).keepAlive(box)).catch(() => {});
      }
    }, keepAliveMs);
    try {
      await this.fleet.install(made.id, target, vm, signal);
      const aside = `before-${made.id}`;
      const room = await this.makeRoom(target, providers[provider].existingMachines ? aside : null);
      if (room.files.length) throw new Error(`The machine on ${label} already has files in ${checkoutRoot}: ${some(room.files)}. Move or delete them there first.`);
      // Packages are built for one CPU, and Git ignores them, so an install brings them back.
      const packages = room.cpu === scan.cpu ? [] : scan.packages;
      const total = scan.bytes - (packages.length ? scan.packageBytes : 0);
      if (room.free !== null && room.free < total + spareBytes) {
        throw new Error(`${vm.name} holds ${gigabytes(total)}, and the new VM has ${gigabytes(room.free)} free. Pick a bigger size.`);
      }
      await this.fleet.installToolsOf(vmId, target, signal);

      const { box: source, shell } = await this.detach(vmId, label, signal);
      signal.throwIfAborted();
      await stopPrograms(source);
      signal.throwIfAborted();
      this.step(vmId, "copying");
      const folders: { from: Folder; to: Folder }[] = [];
      const workspace = { path: checkoutRoot, skip: [...skip, `.vmbridge/${aside}`, ...packages] };
      folders.push({ from: workspace, to: workspace });
      const home = (path: string): Folder => ({ path: `${path}/${openCodeHome}`, skip: ["log", "bin"] });
      if (await this.has(source, home(scan.home).path)) folders.push({ from: home(scan.home), to: home(room.home) });
      let copiedBefore = 0;
      let shownAt = 0;
      const moved = { files: 0, bytes: 0 };
      for (const { from, to } of folders) {
        const { files, bytes } = await copyFolder({ box: source, folder: from }, { box: target, folder: to }, signal, (read) => {
          this.copied = { bytes: Math.min(copiedBefore + read, total), total };
          if (Date.now() - shownAt < 1_000) return;
          shownAt = Date.now();
          this.fleet.emit("changed");
        });
        copiedBefore += bytes;
        moved.files += files;
        moved.bytes += bytes;
      }
      const trees = await readTrees(source, projectFolders(this.store, vmId, shell));
      const copies = await readTrees(target, projectFolders(this.store, vmId, shell), trees.filter(({ repo, path }) => repo !== path));
      const changed = trees.find(({ path, state }) => copies.find((copy) => copy.path === path)?.state !== state);
      if (changed) throw new Error(`Git does not see the same in the copy of ${checkoutRoot}${changed.path.slice(1)} as in the original.`);
      await stopMover(target);
      signal.throwIfAborted();

      // From here T3 may run what is due, such as an automation, on the new machine.
      this.step(vmId, "checking");
      const t3 = await this.checkT3(vm, made.id, target, shell);
      signal.throwIfAborted();
      const note = packages.length
        ? `Install the packages in ${some(packages.map((path) => path.replace(/\/?node_modules$/, "") || checkoutRoot))} again. The new VM has another CPU type, so node_modules did not move.`
        : null;
      this.store.updateVm(made.id, { t3Version: t3.version, t3Credentials: t3.credentials, state: "starting", error: null });
      this.fleet.swapMachines(vmId, made.id, () => {
        this.store.updateVm(vmId, { t3Token: t3.token, lastConnectedAt: Date.now() });
        this.store.updateVm(made.id, { name: `${this.store.vm(vmId)?.name} (old)` });
        this.store.leaveVm(made.id, vmId);
        this.store.updateMove(vmId, { step: "switching", newVmId: null, note });
      });
      this.traffic.record({ kind: "system", operation: `Moved VM to ${label}: ${moved.files} files, ${gigabytes(moved.bytes)}`, vmId, status: "ok" });
    } finally {
      clearInterval(alive);
      this.copied = null;
    }
    await this.finish(vmId).catch((error: unknown) => this.failed("finish the move", error, vmId));
  }

  /** Waits until nothing runs on the VM, then takes it out of use. From there on nothing can start on it. */
  private async detach(vmId: string, label: string, signal: AbortSignal) {
    const deadline = Date.now() + idleWaitMs;
    for (;;) {
      signal.throwIfAborted();
      await this.fleet.ensure(vmId);
      this.movable(vmId);
      const detached = await this.hub.detach(vmId, label, () => this.store.updateMove(vmId, { step: "stopping" }));
      if (detached) return detached;
      if (Date.now() > deadline) throw new Error(`${this.store.vm(vmId)?.name} was in use for half an hour. Move it once its agents are done.`);
      if (this.store.move(vmId)?.step !== "waiting") this.step(vmId, "waiting");
      await sleep(this.idlePollMs);
    }
  }

  /**
   * Looks at the machine being filled, and clears what setup left where the copy goes. On an instance the user already
   * had (AWS), an earlier VM may have left it, so it is put in the folder `aside` instead. Other files there are only
   * listed.
   */
  private async makeRoom(box: Box, aside: string | null) {
    const except = (list: string[]) => `grep -vxF ${list.map((name) => `-e ${quote(name)}`).join(" ")} || true`;
    const clear = Object.entries(installed).map(([folder, list]) => {
      const kept = [...list, ...(folder === "." ? [...Object.keys(installed), ...(aside ? [aside] : [])] : [])];
      const act = aside ? `mkdir -p ${aside}/${folder} && mv -- "${folder}/$name" ${aside}/${folder}/` : `rm -rf -- "${folder}/$name"`;
      return `if [ -d ${folder} ]; then ls -A ${folder} | { ${except(kept)}; } | while IFS= read -r name; do ${act}; done; fi`;
    });
    const output = await runProgram(
      box,
      `cd ${root}
${clear.join("\n")}
if [ -e "$HOME/${openCodeHome}" ]; then ${aside ? `mv -- "$HOME/${openCodeHome}" "$HOME/${openCodeHome}.${aside}"` : `rm -rf -- "$HOME/${openCodeHome}"`}; fi
printf 'cpu\\t%s\\nhome\\t%s\\nfree\\t%s\\n' "$(uname -m)" "$HOME" "$(df -Pk ${checkoutRoot} | awk 'NR == 2 { print $4 }')"
ls -A ${checkoutRoot} | { ${except([".vmbridge", "lost+found"])}; } | sed 's/^/file\\t/'`,
      "Preparing the new VM",
    );
    const lines = output.split("\n").map((line) => line.split("\t") as [string, string?]);
    const value = (key: string) => lines.find(([name]) => name === key)?.[1] ?? "";
    const free = Number(value("free"));
    return { cpu: value("cpu"), home: value("home"), free: value("free") && Number.isFinite(free) ? free * 1024 : null, files: lines.flatMap(([key, name]) => (key === "file" && name ? [name] : [])) };
  }

  private async has(box: Box, path: string) {
    return (await runProgram(box, `if [ -d ${quote(path)} ]; then printf yes; fi`, "Looking for OpenCode's data")) === "yes";
  }

  /** Starts T3 on the copy, connects to it as to any VM, and compares what it lists with what the old VM's T3 did. */
  private async checkT3(vm: VmRow, newVmId: string, box: Box, shell: Shell) {
    let server = await startT3(box, vm.t3Token);
    const known = str(this.hub.nativeConfig(vm.id)?.environment?.environmentId);
    if (known && server.descriptor.environmentId !== known) throw new Error("T3 on the new VM did not open the copied data.");
    const preview = await box.preview(t3Port);
    const open = () => new Backend(newVmId, preview, server.token, this.fleet.openSocket, server.descriptor.environmentId);
    let backend = open();
    try {
      try {
        await backend.connect();
      } catch (error) {
        if (!(error instanceof TokenRejected)) throw error;
        server = await startT3(box, null);
        backend = open();
        await backend.connect();
      }
      const copy = await backend.json<Shell>("/api/orchestration/shell");
      const threads = new Set(threadsOf(copy).map((row) => row.id));
      const projects = new Set(idsOf(copy.projects));
      const lost = [...threadsOf(shell).filter((row) => !threads.has(row.id)), ...(shell.projects ?? []).filter((row) => !projects.has(row.id))];
      if (lost.length) throw new Error(`T3 on the new VM does not list ${some(lost.map((row) => `"${str(row.title) ?? row.id}"`))}.`);
      return server;
    } finally {
      await backend.close();
    }
  }

  /** Puts the old VM to sleep and connects to the VM on its new machine. */
  private async finish(vmId: string) {
    const old = this.store.vms().find((vm) => vm.movedTo === vmId && vm.state !== "sleeping");
    const [slept, connected] = await Promise.allSettled([old && this.retire(old.id), this.fleet.ensure(vmId)]);
    // Either shows on its own VM, and the usual tries go on there: the move itself is done.
    if (slept.status === "rejected") this.failed("put the old VM to sleep", slept.reason, old?.id);
    if (connected.status === "rejected") this.failed("connect to the moved VM", connected.reason, vmId);
    const move = this.store.move(vmId);
    if (!move) return;
    if (move.note) this.step(vmId, "done");
    else this.store.deleteMove(vmId);
    this.fleet.emit("changed");
    const name = this.store.vm(vmId)?.name;
    this.fleet.emit("notice", { tag: `move-${vmId}`, title: `${name} moved to ${providers[move.provider].label}`, body: move.note ?? "The old VM is asleep. Delete it once you no longer need it." });
  }

  private async retire(oldVmId: string) {
    // The next start is far away or never, so nothing of the copy may wait there.
    await this.machine(oldVmId).then(stopMover).catch(() => {});
    await this.fleet.sleep(oldVmId);
  }

  /**
   * Ends a move that did not get to the exchange: stops the new machine, brings the old one back into use, then deletes
   * the new one, which only ever held a copy. Works from what is saved alone, so it does the same after a restart.
   * Without a `reason`, the user cancelled it.
   */
  private async undo(vmId: string, reason: string | null) {
    const move = this.store.move(vmId);
    if (!move) return;
    const { newVmId, step } = move;
    const detached = step === "stopping" || step === "copying" || step === "checking";
    let gone = false;
    if (step === "checking" && newVmId) {
      // T3 may run there, and must not beside the old VM's. One that cannot be stopped goes first.
      const stopped = await this.machine(newVmId).then(stopPrograms).then(
        () => true,
        () => false,
      );
      if (!stopped) {
        this.store.updateMove(vmId, { step: "failed" });
        gone = await this.discard(newVmId);
      }
    }
    // The program that sent the files holds T3's port.
    await this.machine(vmId).then(stopMover).catch(() => {});
    if (reason) this.failed(`Move to ${providers[move.provider].label}`, reason, vmId);
    // A provider's own words may end without a full stop.
    const notes = [reason?.replace(/[^.!?]$/, "$&."), "Everything is still on this VM, as before."];
    // T3 runs what is due as it starts, so it may have begun there and now runs again here.
    if (step === "checking" && (this.hub.nextRun(vmId) ?? Infinity) <= Date.now()) notes.push("An automation was due, and may have started on the new VM before it was stopped.");
    this.store.updateMove(vmId, { step: "failed", note: reason && notes.join(" ") });
    this.fleet.emit("changed");
    if (detached) {
      // A failure shows on the VM, as for any wake.
      if (this.stopping) await this.fleet.sleep(vmId).catch(() => {});
      else void this.fleet.ensure(vmId).catch(() => {});
    }
    if (newVmId && !gone) gone = await this.discard(newVmId);
    if (!reason && (gone || !newVmId)) this.store.deleteMove(vmId);
    this.fleet.emit("changed");
  }

  /** Deletes a half filled VM. One the provider would not delete stays in the list, asleep once idle, for the user to delete. */
  private async discard(vmId: string) {
    for (const pause of [...this.deletePausesMs, null]) {
      try {
        await this.fleet.destroy(vmId);
        return true;
      } catch (error) {
        if (pause === null || this.stopping) {
          this.store.updateVm(vmId, { state: "error", error: `VM Bridge could not delete this unfinished copy, so you may still pay for it: ${message(error)}` });
          this.failed("delete an unfinished copy", error, vmId);
          break;
        }
        await sleep(pause);
      }
    }
    return false;
  }
}
