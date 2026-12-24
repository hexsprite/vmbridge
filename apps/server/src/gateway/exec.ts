// `vmbridge exec`: one command on a VM, its output as it comes, then its exit code.
import type { ExecEvent } from "@vmbridge/contracts";
import { BadRequest, body } from "../admin.ts";
import { message } from "../fleet.ts";
import type { Box } from "../providers/index.ts";
import { sleep } from "../runtime.ts";
import { removeWorktreeProgram } from "../vm/opencode.ts";
import { checkoutRoot, quote, root, runProgram } from "../vm/runtime.ts";
import type { Clones } from "./clones.ts";
import type { Hub } from "./hub.ts";
import { jsonLines } from "./json-lines.ts";
import { branchName } from "./opencode-launch.ts";
import { normalizeRemote } from "./repos.ts";
import { findVm, refused, wakeError } from "./vms.ts";

/** The longest a command may run. The sandbox SDK ends one after 2 minutes unless told otherwise. */
const longestMs = 24 * 60 * 60_000;
const holdEveryMs = 60_000;
/** How long after VM Bridge last held it a VM made for one command is deleted, for when VM Bridge stopped meanwhile. */
const temporaryMs = 10 * 60_000;
/** How long whoever ends a VM, or VM Bridge, waits for its commands to stop. A restart as a whole gets 10 seconds. */
const stopMs = 5_000;
/** The exit code for VM Bridge's own failures, as `timeout`, `env` and `docker run` have it. */
const failedExit = 125;

interface Running {
  vmId: string;
  command: string;
  stop: AbortController;
  /** Rejects once the VM is gone, with the command on it. */
  lost: PromiseWithResolvers<never>;
  /** Settles once the command stopped and its checkout is gone. */
  ended: Promise<void>;
}

interface Asked {
  command: string[];
  /** The named VM's ID. */
  vmId: string | null;
  /** Whether it gets a new VM, deleted afterwards. */
  temporary: boolean;
  remote: string | null;
  branch: string | null;
}

/** Where a command runs. `checkout` is the one its worktree, `directory`, belongs to. */
interface Place {
  box: Box;
  directory: string;
  worktree?: { checkout: string; name: string };
}

type Send = (event: ExecEvent) => void;

/** The commands running now. */
export class Commands {
  private readonly running = new Set<Running>();
  /** VMs made for one command that are being deleted after it. */
  private readonly deleting = new Set<Promise<void>>();

  constructor(
    private readonly hub: Hub,
    private readonly clones: Clones,
  ) {
    hub.stopCommands = (vmId, why) => this.stop(vmId, why);
    // A VM put to sleep or deleted some other way. When only its T3 connection dropped, its commands run on.
    hub.fleet.on("offline", (vmId) => {
      const state = hub.store.vmState(vmId);
      if (state !== null && state !== "sleeping" && state !== "gone") return;
      for (const entry of this.running) if (entry.vmId === vmId) entry.lost.reject(new Error("The VM went away before the command finished."));
    });
  }

  /** The commands running on a VM, as someone typed them, short enough to name in a sentence. */
  on(vmId: string) {
    return [...this.running].filter((entry) => entry.vmId === vmId).map(({ command }) => (command.length > 80 ? `${command.slice(0, 77)}...` : command));
  }

  private async stop(vmId: string, why: string) {
    const stopping = [...this.running].filter((entry) => entry.vmId === vmId);
    for (const entry of stopping) entry.stop.abort(new Error(`${why}, so the command was stopped.`));
    if (stopping.length) await Promise.race([Promise.all(stopping.map(({ ended }) => ended)), sleep(stopMs)]);
  }

  /** As VM Bridge stops: waits for every command, whose devices it has already let go, though not for long. */
  async ended() {
    const all = Promise.all([...this.running].map(({ ended }) => ended)).then(() => Promise.all(this.deleting));
    if (this.running.size + this.deleting.size) await Promise.race([all, sleep(stopMs)]);
  }

  /**
   * Runs what a device asks for and answers in JSON lines (see `ExecEvent`). The command stops once the device hangs up,
   * or `ended` aborts, as when the device is removed. `done` runs after.
   */
  async fetch(request: Request, ended: AbortSignal, done: () => void): Promise<Response> {
    try {
      const asked = this.asked(await body(request));
      return jsonLines<ExecEvent>(request, (send, gone) => this.run(asked, send, AbortSignal.any([gone, ended])).finally(done));
    } catch (error) {
      done();
      return refused(error);
    }
  }

  private asked({ command, vm, rm, remote, branch }: Record<string, unknown>): Asked {
    if (!Array.isArray(command) || !command.length || !command.every((word) => typeof word === "string" && !word.includes("\0"))) {
      throw new BadRequest("Send the command as a list of words.");
    }
    const temporary = rm === true;
    if (typeof vm !== "string" && typeof remote !== "string" && !temporary) throw new BadRequest("Name a VM or a repository.");
    const vmId = typeof vm === "string" ? findVm(this.hub.store, vm).id : null;
    if (vmId) this.hub.fleet.checkWake(vmId);
    return {
      command: command as string[],
      vmId,
      temporary,
      remote: typeof remote === "string" ? normalizeRemote(remote) : null,
      branch: typeof branch === "string" && branchName(branch) ? branch : null,
    };
  }

  private async run(asked: Asked, send: Send, gone: AbortSignal) {
    const { store, traffic } = this.hub;
    const started = performance.now();
    let vmId: string | undefined;
    try {
      vmId = await this.vm(asked, send, gone);
      await this.runOn(vmId, asked, send, gone);
      traffic.record({ kind: "system", operation: "vb exec", vmId, status: "ok", durationMs: Math.round(performance.now() - started) });
    } catch (error) {
      // Leaving is how a person stops a command. It is not a failure.
      if (!gone.aborted) traffic.record({ kind: "system", operation: "vb exec", vmId: vmId && store.vmLabel(vmId) ? vmId : undefined, status: "error", reason: message(error) });
      throw error;
    }
  }

  /** The VM a command runs on, which may still sleep: the named one, a new one, or the repository's, made when it has none. */
  private async vm({ vmId, temporary, remote }: Asked, send: Send, signal: AbortSignal) {
    const { fleet } = this.hub;
    if (vmId) return vmId;
    if (temporary) {
      send({ step: "Creating a VM" });
      return (await fleet.create({ ...(remote ? { ...fleet.placement(remote), url: remote } : {}), discardOnError: true, signal, deleteAt: Date.now() + temporaryMs })).id;
    }
    return fleet.place(this.clones.add(remote!).id, (step) => send({ step }), { signal, detail: (detail) => send({ detail }), forOpenCode: true });
  }

  private async runOn(vmId: string, asked: Asked, send: Send, gone: AbortSignal) {
    const { fleet, store } = this.hub;
    const { temporary } = asked;
    // Taken before anything else can wait, so the idle sweep never finds the VM free in between.
    const release = fleet.lease(vmId);
    // The sweep leaves a held VM alone, so nothing else tells its provider that it is in use.
    const hold = setInterval(() => {
      void fleet.keepAlive(vmId).catch(() => {});
      if (fleet.temporary(vmId)) fleet.deleteAt(vmId, Date.now() + temporaryMs);
    }, holdEveryMs);
    const over = Promise.withResolvers<void>();
    const entry: Running = { vmId, command: asked.command.join(" "), stop: new AbortController(), lost: Promise.withResolvers(), ended: over.promise };
    entry.lost.promise.catch(() => {});
    this.running.add(entry);
    const signal = AbortSignal.any([gone, entry.stop.signal]);
    let place: Place | undefined;
    try {
      place = await this.prepare(vmId, asked, send, signal);
      signal.throwIfAborted();
      send({ step: `Running on ${store.vmLabel(vmId)?.name ?? vmId}` });
      const exit = await Promise.race([execute(place, asked.command, send, signal), entry.lost.promise]);
      // Why it was stopped, when that is what ended it.
      signal.throwIfAborted();
      await this.tidy(vmId, place, send);
      place = undefined;
      send({ exit });
    } finally {
      clearInterval(hold);
      // Stopped or failed: there is nobody left to tell, or the reason matters more.
      if (place && !temporary && fleet.machineReady(vmId)) await this.tidy(vmId, place, () => {});
      this.running.delete(entry);
      fleet.touch(vmId);
      release();
      // Marked as not trusted meanwhile, it stays (see `Fleet.distrust`).
      if (fleet.temporary(vmId)) this.delete(vmId);
      over.resolve();
    }
  }

  /** Deletes a VM made for one command, which nobody waits for. `Fleet.deleteExpired` tries again when the provider would not. */
  private delete(vmId: string) {
    const deleted = this.hub
      .deleteVm(vmId)
      .catch((error: unknown) => this.hub.traffic.record({ kind: "provider", operation: "delete VM", vmId, status: "error", reason: message(error) }))
      .finally(() => this.deleting.delete(deleted));
    this.deleting.add(deleted);
  }

  /** Wakes the VM without waiting for T3 and, for a repository, makes a checkout there. */
  private async prepare(vmId: string, { vmId: named, temporary, remote, branch }: Asked, send: Send, signal: AbortSignal): Promise<Place> {
    const { fleet, store } = this.hub;
    if (!fleet.machineReady(vmId)) send({ step: fleet.wakeStep(vmId) });
    const box = await fleet.machine(vmId, (detail) => send({ detail })).catch((error: unknown) => {
      throw wakeError(store, vmId, error);
    });
    signal.throwIfAborted();
    if (named || !remote) return { box, directory: checkoutRoot };
    let checkout: string | null | undefined;
    if (temporary) {
      send({ step: "Cloning the repository" });
      checkout = await fleet.cloneAside(vmId, remote, signal);
    } else checkout = this.clones.find(remote)?.vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (!checkout) throw new Error("The repository was removed from the VM meanwhile.");
    // The command may use any branch or tag.
    await fleet.wholeClone(vmId, checkout);
    signal.throwIfAborted();
    send({ step: "Making a checkout" });
    const { name, path, base } = await fleet.worktreeOf(vmId, checkout, branch);
    if (base !== branch) send({ notice: branch ? `origin has no branch ${branch}, so this runs on ${base}.` : `This repository is on no branch here, so this runs on ${base}.` });
    return { box, directory: path, worktree: { checkout, name } };
  }

  /** Removes a command's checkout, unless the command left work in it that is not pushed. */
  private async tidy(vmId: string, { box, directory, worktree }: Place, send: Send) {
    if (!worktree) return;
    const vm = this.hub.store.vmLabel(vmId)?.name ?? vmId;
    await runProgram(box, removeWorktreeProgram(worktree.checkout, worktree.name), "Removing a checkout", 60_000).then(
      (answer) => {
        if (answer !== "removed") send({ notice: `The command left changes that are not pushed, so its checkout stays on ${vm}: ${directory}` });
      },
      (error: unknown) => this.hub.traffic.record({ kind: "system", operation: "Removing the checkout of vb exec", vmId, status: "error", reason: message(error) }),
    );
  }
}

/** Runs a command in the VM's environment, as agents have it, and answers its exit code. */
async function execute({ box, directory }: Place, command: string[], send: Send, signal: AbortSignal) {
  const program = `. ${root}/env\ncd -- ${quote(directory)} || exit ${failedExit}\nexec ${command.map(quote).join(" ")} </dev/null`;
  // The output is passed on, not kept. The SDK says how much there was, as it drops what comes in pieces over 1 MB.
  const handle = box.run(program, { timeoutMs: longestMs, signal, maxOutputBytes: 1 });
  let received = 0;
  for await (const { stream, text } of handle) {
    received += Buffer.byteLength(text);
    send(stream === "stdout" ? { stdout: text } : { stderr: text });
  }
  const { exitCode, stdout, stderr } = await handle;
  signal.throwIfAborted();
  if (exitCode === null) throw new Error("The command was stopped on the VM before it finished.");
  const lost = produced(stdout) + produced(stderr) - received;
  if (lost > 0) send({ notice: `${lost} bytes of the output were lost: the VM's provider sent too much at once. Write long output to a file.` });
  return exitCode;
}

/** The bytes a command wrote, from what the SDK keeps of a stream with `maxOutputBytes: 1`. */
export function produced(kept: string) {
  const cut = /^([^]*)\n\[(\d+) bytes cut\]\n([^]*)$/.exec(kept);
  return cut ? Buffer.byteLength(cut[1]!) + Number(cut[2]) + Buffer.byteLength(cut[3]!) : Buffer.byteLength(kept);
}
