import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { SandboxError, type Preview } from "@opencoredev/sandbox-sdk";
import type { ProviderId, ProviderSetup, VmShape, VmSize, VmState } from "@vmbridge/contracts";
import { hasScreen, hasSize, providers, sizeOf, type Box, type Driver } from "./providers/index.ts";
import { isNoCapacity, isTakenBack, type CreateVm, type SignIn } from "./providers/types.ts";
import { buildSeconds } from "./benchmarks.ts";
import { BudgetReached } from "./budget.ts";
import { fit, machineRequest, mixReason, mostGb, projectNeed, rank, type Offer } from "./picker.ts";
import { hourlyUsd } from "./pricing.ts";
import { envVars, type Settings, type Secrets } from "./settings.ts";
import { busyNotice, choose, maxVmsPerProject, overflowRetryMs, roomiest, type VmLoad } from "./placement.ts";
import { primaryVm, type ProjectRow, type Store, type VmRow } from "./store.ts";
import { sleep, type OpenSocket } from "./runtime.ts";
import type { Traffic } from "./traffic.ts";
import { Backend, TokenRejected } from "./vm/backend.ts";
import type { AgentAuth } from "./agent-auth/profiles.ts";
import { githubName } from "./gateway/repos.ts";
import { hasLiveWork, type Shell } from "./gateway/types.ts";
import type { Skills } from "./skills.ts";
import { Bases } from "./vm/bases.ts";
import { newToken } from "./auth/tokens.ts";
import {
  findWorktreeProgram,
  fixWorktreeLinks,
  listWorktreesProgram,
  openCodeBusy,
  openCodeSchedule,
  OpenCodeServer,
  opencodePort,
  devRelayHeaders,
  devRelayPort,
  devRelayProgram,
  readWorktreeState,
  removeWorktreeProgram,
  startOpenCode,
  stopOpenCode,
  worktreeName,
  worktreePath,
  worktreeStateProgram,
  type WorktreeState,
} from "./vm/opencode.ts";
import { syncSkills } from "./vm/skills.ts";
import { checkoutRoot, cloneProgram, credentialsFingerprint, prepareVm, quote, readCodexAuth, root, runProgram, resolveT3Version, startT3, t3Port, writeCodexAuth, writeCredentials, type VmCredentials } from "./vm/runtime.ts";

type FleetEvents = {
  /** The VM can serve OpenCode, even if T3 has not connected yet. */
  prepared: [vmId: string];
  /** A VM's T3 server is connected and subscribed. */
  awake: [vmId: string];
  /** A VM went to sleep, disconnected, or was removed. */
  offline: [vmId: string];
  /** VM Bridge started waking a VM (`fromSleep`), or connecting again to one that kept running. `awake` or `wakeFailed` follows. */
  waking: [vmId: string, fromSleep: boolean];
  /** What a wake or reconnect started with `waking` is doing now, in a few plain words. */
  wakeDetail: [vmId: string, detail: string];
  /** A wake or reconnect started with `waking` failed. */
  wakeFailed: [vmId: string, reason: string];
  /** A VM the provider had no machine for, or whose machine started without VM Bridge, is awake again (see `watchMachines`). */
  back: [vmId: string];
  /** The provider takes an awake VM's machine back soon, as AWS does with a spot instance two minutes ahead (see `watchReclaims`). */
  reclaiming: [vmId: string];
  /** An agent on the VM asked for more memory (see vm/memory-skill.ts). */
  wantsMemory: [vmId: string];
  /** Something the user should hear about even when they are not looking, shown as a notification. */
  notice: [notice: Notice];
  /** Anything the dashboard shows about the fleet changed. */
  changed: [];
};

/** A notification. Notices with the same `tag` replace each other. */
export interface Notice {
  tag: string;
  title: string;
  body: string;
}

export class NoProvider extends Error {
  constructor() {
    super("Choose a VM provider in the VM Bridge dashboard first.");
  }
}

/** A worktree `findWorktree` looked for is on none of the project's VMs, as opposed to one it could not open. */
export class WorktreeGone extends Error {}

export class SettingUp extends Error {
  constructor(provider: ProviderId) {
    super(`${providers[provider].label} is still setting up. Try again when it is ready in the VM Bridge dashboard.`);
  }
}

/**
 * Logs how long each step of a VM operation took, one line per step, so slow wakes and connects show where the time
 * went. Only step names and durations: never commands or their output.
 */
function stopwatch(operation: string, vmId: string) {
  const started = performance.now();
  let last = started;
  return {
    lap(step: string) {
      const now = performance.now();
      console.log(`[${operation} ${vmId}] ${step}: ${Math.round(now - last)} ms`);
      last = now;
    },
    done() {
      console.log(`[${operation} ${vmId}] total: ${Math.round(performance.now() - started)} ms`);
    },
  };
}

/** Whether a VM may be running at its provider: it connected since it last went to sleep. */
export const mayBeAwake = (vm: VmRow) => Boolean(vm.sandboxId) && (vm.lastConnectedAt ?? 0) > (vm.lastSleptAt ?? 0);

const shortId = () =>crypto.randomUUID().replaceAll("-", "").slice(0, 12);

/** How often to look for untracked VMs before a create, after the check on start. */
export const reconcileEveryMs = 10 * 60_000;

/**
 * What VM Bridge reaches on each VM. Railway opens only the ports a VM was made or last woken with, so a Railway VM
 * awake from before a port was added reaches it once it sleeps and wakes. Other providers open any port on demand.
 */
const vmPorts = [t3Port, opencodePort, devRelayPort];
/** How often the sidebar's look at a worktree fetches its base branch, to say how far behind it is. */
const baseFetchMs = 10 * 60_000;
/** Provider keys VM Bridge creates: a VM's ID, with a suffix when it starts from a snapshot or checkpoint. */
const vmKey = /^([0-9a-f]{12})(?:-[0-9a-z]+)?$/;
/** Provider keys of base snapshot build VMs (see vm/bases.ts). */
const buildKey = /^base-[0-9a-f]{12}$/;

/** Provider config: the non-secret options plus every secret field, read from the secrets table. */
export function providerValues(settings: Settings, secrets: Secrets, id: ProviderId) {
  const values = { ...settings.get("providerOptions")[id] };
  for (const field of providers[id].fields) {
    if (field.kind !== "secret") continue;
    const value = secrets.get(`provider.${id}.${field.key}`);
    if (value) values[field.key] = value;
  }
  return values;
}

/** Where a new VM can be created. */
interface Target {
  provider: ProviderId;
  size: VmSize;
  /** For ComputeSDK: the provider behind it to use, and its name. */
  at?: { id: string; name: string };
  /** Why VM Bridge picked it. */
  reason?: string;
}

/** Where a project's next VM comes from. */
interface Plan {
  /** Where to create one, best first. Each is for when the ones before it fail. */
  targets: Target[];
  /** Whether a VM that is already there does as well. */
  shares: (vm: VmRow) => boolean;
}

/** The machine a message asked for (see `machineRequest`). */
interface Wish {
  provider?: ProviderId;
  /** The name of a provider behind ComputeSDK. */
  at?: string;
  memoryGb?: number;
}

/** How many of the best offers a new VM tries. */
const bestTries = 3;
const unmetWish = "The machine you asked for was not available, so this thread runs on a usual one.";

const repoName = (url: string) =>
  new URL(url).pathname.split("/").filter(Boolean).pop()?.replace(/\.git$/, "") || "repository";

/** Where a new top-level thread went. `notice` is set when that VM had no room for it. */
export interface ThreadPlacement {
  vmId: string;
  notice: string | null;
}

interface Wake {
  promise: Promise<Backend>;
  /** OpenCode can use the VM before T3 starts. */
  prepared: PromiseWithResolvers<Box>;
  waiters: number;
  /** Only a cold wake still preparing the VM can be stopped. */
  controller?: AbortController;
}

interface PlacementOptions {
  /** With a VM to fall back to, a failed create leaves no error card behind. */
  discardOnError?: boolean;
  signal?: AbortSignal;
  /** T3 already knows the project, or registration is about to be sent. */
  onCommit?: () => void;
  /** What the current step is doing now, while a VM wakes. */
  detail?: (text: string) => void;
  /** OpenCode needs the VM prepared but does not wait for T3. */
  forOpenCode?: boolean;
}

/**
 * Owns every VM: creating, waking, connecting to its T3 server, cloning its project, and sleeping.
 * Projects share VMs with room, and a busy project spreads over more (see `addVm` and `placeThread`). Each VM operation runs
 * under that VM's lock, and each project's placement under the project's.
 */
export class Fleet extends EventEmitter<FleetEvents> {
  private readonly backends = new Map<string, Backend>();
  private readonly boxes = new Map<string, Box>();
  /**
   * VMs running and prepared (sign-ins, tools and skills in place), whether or not T3 answers yet. OpenCode needs only
   * this, so it never waits for T3 (see `machine`).
   */
  private readonly prepared = new Set<string>();
  private readonly connecting = new Map<string, Wake>();
  /** T3 knowing each project on each VM, by `vmId:projectId`, checked once while VM Bridge runs (see `registered`). */
  private readonly registrations = new Map<string, Promise<void>>();
  /** OpenCode on awake VMs, from its first use until the VM goes offline. */
  private readonly opencodes = new Map<string, OpenCodeServer | Promise<OpenCodeServer>>();
  /** VMs being woken for OpenCode (see `machine`), whose server starts while the wake prepares the VM. */
  private readonly openCodeWakes = new Set<string>();
  /** Machines woken from a sleep that ends their processes, so nothing of OpenCode runs there until VM Bridge starts it. */
  private readonly restarted = new WeakSet<Box>();
  /** OpenCode's preview, asked for as a wake for OpenCode starts: a new boxd route takes many seconds to answer. */
  private readonly openCodePreviews = new WeakMap<Box, Promise<Preview>>();
  /** When each OpenCode worktree's base branch was last fetched, by `<vmId>/<name>`. */
  private readonly baseFetchedAt = new Map<string, number>();
  /** Previews of the relay to dev servers' ports (see `portPreview`), by the machine they were made on, with the driver that made them. */
  private readonly relayPreviews = new WeakMap<Box, { driver: Driver; preview: Promise<Preview> }>();
  /** Connections `runningOpenCode` made to read OpenCode, for the machine they were made on. */
  private readonly openCodeReaders = new WeakMap<Box, Promise<OpenCodeServer>>();
  private readonly placing = new Map<string, Promise<string>>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly leases = new Map<string, number>();
  /** Checkout folders picked for a clone not recorded yet, as `vmId:path` (see `reserveCheckout`). */
  private readonly checkoutsInFlight = new Set<string>();
  private readonly drivers = new Map<ProviderId, { signature: string; driver: Driver }>();
  /** The first VM started to read T3's configuration, shared by everyone asking at once. */
  private bootstrapping?: Promise<string>;
  /** Fingerprint of the sign-ins and variables VM Bridge last gave out on each provider's VMs, once it has. */
  private readonly latest = new Map<ProviderId, string>();
  /** VMs whose T3 server could not be restarted for these sign-ins, so the idle sweep stops trying. */
  private readonly unrestartable = new Map<string, string>();
  /** The T3 version VMs should run, as last looked up: the pinned one or npm's latest. */
  private t3Target: string | null = null;
  /** VMs that could not move to this T3 version, so the idle sweep stops trying until a newer one comes out. */
  private readonly notUpdated = new Map<string, string>();
  /** VMs installing a new T3 version while the old one still serves. */
  private readonly installingT3 = new Set<string>();
  /** When adding a VM to each project last failed. */
  private readonly overflowFailedAt = new Map<string, number>();
  /** When each provider was last checked for untracked VMs, and the check running now. */
  private readonly reconciledAt = new Map<ProviderId, number>();
  private readonly reconciling = new Map<ProviderId, Promise<void>>();
  /** VMs the provider had no machine for, such as AWS without spot capacity, when VM Bridge last tried each, and how often it tried again. */
  private readonly waiting = new Map<string, { at: number; tries: number }>();
  /** VMs that would not wake at a bigger size, so they keep theirs until VM Bridge restarts. */
  private readonly notResized = new Set<string>();
  /** VMs whose machine the provider took back, or is about to, recorded once each until the VM connects again. */
  private readonly reclaimed = new Set<string>();
  private closed = false;
  readonly bases: Bases;

  /** Pauses before each try to reconnect a VM whose T3 connection dropped. After the last, it is put to sleep. */
  reconnectPausesMs = [1_000, 5_000, 15_000];

  /**
   * Pauses before each try `retryWaiting` makes to wake a VM the provider had no machine for: a quick burst, since AWS
   * often has capacity again within seconds, then longer waits. The last repeats.
   */
  capacityPausesMs = [5_000, 5_000, 5_000, 60_000, 2 * 60_000];

  /** Runs once a VM's backend is connected, before anyone else can use it. */
  onConnect: (vmId: string, backend: Backend) => Promise<void> = async () => {};

  /** Providers connected by signing in (see `ProviderDefinition.signIn`). */
  signIns: Partial<Record<ProviderId, SignIn & { connection(): string | null }>> = {};

  /** How busy a VM is, for placing threads and repositories. The hub sets it: it knows what runs on each VM. */
  load: (vm: VmRow) => VmLoad = (vm) => ({
    vmId: vm.id,
    awake: Boolean(this.backend(vm.id)),
    turns: 0,
    vcpus: sizeOf(vm.provider, vm.size).vcpus,
    memory: null,
    disk: null,
  });

  /** The files of a project, to guess what its builds need before VM Bridge has seen them run. Empty when unknown. */
  paths: (project: ProjectRow) => Promise<string[]> = async () => [];

  /** Why new VMs and wakes are refused now, such as a spent budget (see `Budget.refusal`). Null: they are not. */
  refusal: () => string | null = () => null;

  private refuse() {
    const reason = this.refusal();
    if (reason) throw new BudgetReached(reason);
  }

  constructor(
    private readonly store: Store,
    private readonly settings: Settings,
    private readonly secrets: Secrets,
    private readonly traffic: Traffic,
    private readonly agents: AgentAuth,
    private readonly skills: Pick<Skills, "state" | "files">,
    readonly openSocket: OpenSocket,
  ) {
    super();
    this.on("offline", (vmId) => this.opencodes.delete(vmId));
    this.bases = new Bases(
      store,
      (provider) => this.driver(provider),
      traffic,
      () => this.labels(),
      (provider) => this.settings.get("providers").includes(provider),
      () => this.emit("changed"),
    );
  }

  driver(provider: ProviderId): Driver {
    const values = providerValues(this.settings, this.secrets, provider);
    const signIn = this.signIns[provider];
    // A refresh changes the tokens but not the connection, so it keeps the driver and the VMs connected through it.
    const connection = signIn?.connection() ?? null;
    const signature = JSON.stringify([values, connection]);
    const cached = this.drivers.get(provider);
    if (cached?.signature === signature) return cached.driver;
    const driver = providers[provider].open({ values, signIn, latest: () => providerValues(this.settings, this.secrets, provider) });
    this.drivers.set(provider, { signature, driver });
    return driver;
  }

  backend(vmId: string): Backend | undefined {
    const backend = this.backends.get(vmId);
    return backend?.open ? backend : undefined;
  }

  /** The provider handle of a connected VM. Undefined while it sleeps, so callers cannot wake it. */
  box(vmId: string): Box | undefined {
    return this.backend(vmId) ? this.boxes.get(vmId) : undefined;
  }

  connected(): string[] {
    return [...this.backends.keys()].filter((id) => this.backend(id));
  }

  leased(vmId: string) {
    return (this.leases.get(vmId) ?? 0) > 0;
  }

  /** Holds a VM awake while a request runs. Call the result once to release. */
  lease(vmId: string, { touch = true } = {}): () => void {
    this.leases.set(vmId, (this.leases.get(vmId) ?? 0) + 1);
    if (touch) this.touch(vmId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.leases.set(vmId, (this.leases.get(vmId) ?? 1) - 1);
    };
  }

  touch(vmId: string, now = Date.now()) {
    this.store.updateVm(vmId, { lastActivityAt: now });
  }

  private async exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(action);
    this.locks.set(key, task);
    try {
      return await task;
    } finally {
      if (this.locks.get(key) === task) this.locks.delete(key);
    }
  }

  private setState(vmId: string, state: VmState, error: string | null = null) {
    this.store.updateVm(vmId, { state, error });
    this.emit("changed");
  }

  private labels() {
    return { vmbridge: this.settings.get("bridgeId").slice(0, 12) };
  }

  /** The size new VMs on a provider get unless a repository rule picks another. */
  private defaultSize(provider: ProviderId): VmSize {
    return this.settings.get("vmSizes")[provider] ?? providers[provider].defaultSize;
  }

  /** The base snapshot new VMs on a provider start from, at the size they get by default. */
  setup(provider: ProviderId): ProviderSetup {
    return this.bases.status(provider, this.defaultSize(provider));
  }

  /**
   * Whether every machine the user picked for a provider of their own machines (AWS) has a VM, so a new one could not
   * start. A VM that failed after claiming its machine still holds it.
   */
  private full(provider: ProviderId | undefined) {
    const count = provider && providers[provider].machineCount?.(providerValues(this.settings, this.secrets, provider));
    if (count === undefined) return false;
    return this.store.vms().filter((vm) => vm.provider === provider && vm.state !== "gone" && vm.sandboxId).length >= count;
  }

  /** No VM is created on a provider while its first base snapshot builds, so none starts the slow way meanwhile. */
  private settingUp(provider: ProviderId) {
    return this.setup(provider).state === "building";
  }

  /** The default provider, or while it sets up, another added provider that is ready. */
  private available(): ProviderId {
    const preferred = this.settings.get("defaultProvider");
    if (!preferred) throw new NoProvider();
    if (!this.settingUp(preferred)) return preferred;
    const other = this.settings.get("providers").find((provider) => !this.settingUp(provider));
    if (!other) throw new SettingUp(preferred);
    return other;
  }

  /** Creates a VM, on the default provider and size unless told otherwise. It is not started or connected yet. */
  async create(choice: Partial<Target> & { discardOnError?: boolean; signal?: AbortSignal } = {}): Promise<VmRow> {
    choice.signal?.throwIfAborted();
    this.refuse();
    const provider = choice.provider ?? this.available();
    if (!this.settings.get("providers").includes(provider)) throw new Error(`Add ${providers[provider].label} in Accounts first.`);
    if (this.settingUp(provider)) throw new SettingUp(provider);
    const size = choice.size ?? this.defaultSize(provider);
    if (!hasSize(provider, size)) throw new Error(`${providers[provider].label} has no ${size} size.`);
    const driver = this.driver(provider);
    const id = shortId();
    this.store.insertVm({ id, provider, name: `vm-${id.slice(0, 6)}`, size, state: "provisioning", createdAt: Date.now(), machine: choice.at?.name, reason: choice.reason });
    this.emit("changed");
    // Under the VM's lock, so deleting a VM that is still being created waits and then deletes it at the provider too.
    return this.exclusive(id, async () => {
      const started = performance.now();
      const watch = stopwatch("create", id);
      let box: Box;
      let based: boolean;
      try {
        ({ box, based } = await this.createBox(provider, driver, { key: id, size: sizeOf(provider, size), labels: this.labels(), ports: vmPorts, signal: choice.signal, at: choice.at?.id }));
        watch.lap(based ? "provider create from base snapshot" : "provider create");
      } catch (error) {
        this.traffic.record({ kind: "provider", operation: "create VM", vmId: id, status: "error" });
        const failed = this.store.vm(id);
        if (failed && !choice.signal?.aborted) this.store.recordVmEvent(failed, "failed");
        // A refused create leaves nothing at the provider, so a caller with its own error report drops the row.
        if (choice.discardOnError || choice.signal?.aborted) {
          this.store.deleteVm(id);
          this.emit("changed");
        } else this.setState(id, "error", message(error));
        throw error;
      }
      // A provider create cannot be interrupted. Discard a late result before exposing it to placement,
      // unless another caller already queued a wake for this VM. Keep a failed deletion tracked.
      if (choice.signal?.aborted && !this.connecting.has(id) && !this.leased(id)) {
        try {
          await driver.destroy(box.id);
          this.store.deleteVm(id);
        } catch (error) {
          this.store.updateVm(id, { sandboxId: box.id });
          this.setState(id, "error", message(error));
          this.failed("delete cancelled VM", error, { vmId: id, provider });
        }
        this.emit("changed");
        choice.signal.throwIfAborted();
      }
      this.store.updateVm(id, { sandboxId: box.id });
      const vm = this.store.vm(id);
      if (!vm) {
        // The row went away some other way: do not leave a billable VM nobody knows about. `reconcile` retries a failed delete.
        await driver.destroy(box.id).catch((error) => this.failed("delete VM", error, { vmId: id, provider }));
        throw new Error(`VM ${id} was deleted while it was being created.`);
      }
      this.boxes.set(id, box);
      const operation = based ? "create VM from base snapshot" : "create VM";
      const durationMs = Math.round(performance.now() - started);
      this.traffic.record({ kind: "provider", operation, vmId: id, status: "ok", durationMs });
      this.store.recordVmEvent(vm, "create", durationMs);
      return vm;
    });
  }

  /**
   * Creates a VM at the provider from the current base snapshot, or the plain way when there is none yet. Then starts
   * building a new snapshot when one is due.
   */
  private async createBox(provider: ProviderId, driver: Driver, input: CreateVm): Promise<{ box: Box; based: boolean }> {
    const { signal } = input;
    // Leftover VMs can hold the last VM the provider allows.
    signal?.throwIfAborted();
    await this.bases.reap(provider);
    signal?.throwIfAborted();
    if (Date.now() - (this.reconciledAt.get(provider) ?? -Infinity) >= reconcileEveryMs) await this.reconcile(provider);
    signal?.throwIfAborted();
    // Without the t3 version there is no telling which snapshot is current. Opening the VM will report the failure.
    const version = await this.t3Version().catch(() => null);
    signal?.throwIfAborted();
    if (!version) return { box: await driver.create(input), based: false };
    const choice = this.bases.choose(provider, input.size.id, version);
    let rebuild = choice.rebuild;
    let created: { box: Box; based: boolean } | undefined;
    if (choice.from) {
      try {
        created = { box: await driver.create(input, choice.from), based: true };
      } catch (error) {
        signal?.throwIfAborted();
        this.traffic.record({ kind: "provider", operation: `create VM from base snapshot: ${message(error)}`, vmId: input.key, status: "error" });
        // A full plan would refuse a plain create too. Only a snapshot the provider no longer has is replaced: other
        // errors leave a working one alone and fall back to a plain create.
        if (error instanceof SandboxError && error.code === "quota") throw error;
        if (error instanceof SandboxError && error.code === "not_found") {
          this.bases.failed(provider, input.size.id, choice.from);
          rebuild = true;
        }
      }
    }
    if (!created) {
      signal?.throwIfAborted();
      created = { box: await driver.create(input), based: false };
    }
    if (rebuild && !signal?.aborted) this.bases.rebuild(provider, input.size.id, version);
    return created;
  }

  /**
   * Builds the base snapshot for new VMs on a provider, at the size they get by default, when it has none or an outdated
   * one. Without one the build counts as started right away, so no VM is created there before it is done.
   * `retry` builds again after a failure.
   */
  prepareBase(provider: ProviderId, retry = false) {
    if (!this.bases.supported(provider)) return;
    const size = this.defaultSize(provider);
    const version = this.t3Version();
    if (!this.store.base(provider, size)?.snapshot) return this.bases.rebuild(provider, size, version, retry);
    void version
      .then((resolved) => {
        // Removed while the version resolved.
        if (!this.settings.get("providers").includes(provider)) return;
        if (this.bases.choose(provider, size, resolved).rebuild) this.bases.rebuild(provider, size, resolved, retry);
      })
      .catch(() => {});
  }

  /** `prepareBase` for every added provider, as on start or once the default size or T3 version changes. */
  prepareBases(retry = false) {
    for (const provider of this.settings.get("providers")) this.prepareBase(provider, retry);
  }

  /** The T3 version VMs should run, looked up again when `fresh`. Remembered for `t3Update`, which cannot wait. */
  private async t3Version(fresh = false) {
    const version = await resolveT3Version(this.settings.get("t3Version"), fresh);
    if (version !== this.t3Target) {
      this.t3Target = version;
      this.emit("changed");
    }
    return version;
  }

  /**
   * Hourly, and when the T3 version setting changes: looks the version up again and rebuilds every base snapshot that
   * does not hold it. New VMs start from the previous snapshot meanwhile, and awake VMs move to it in the idle sweep
   * once nothing runs on them. When npm cannot be reached, the next check tries again.
   */
  async checkT3(retry = false) {
    await this.t3Version(true).catch(() => {});
    this.prepareBases(retry);
  }

  /**
   * The T3 version a VM moves to once nothing runs on it, or as it wakes. Null when it runs that one already, never
   * started T3 (it installs the current one as it does), or could not move to it.
   */
  t3Update(vm: VmRow): { version: string; installing: boolean } | null {
    const version = this.t3Target;
    if (!version || !vm.t3Version || vm.t3Version === version || this.notUpdated.get(vm.id) === version) return null;
    return { version, installing: this.installingT3.has(vm.id) };
  }

  /** Concurrent callers share a wake. Only the last one leaving can stop preparation. */
  ensure(vmId: string, signal?: AbortSignal): Promise<Backend> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const ready = this.backend(vmId);
    if (ready) return Promise.resolve(ready);
    let wake = this.connecting.get(vmId);
    if (!wake || wake.controller?.signal.aborted) {
      // A new arrival during cancellation waits for cleanup under the VM lock, then starts fresh.
      const prepared = Promise.withResolvers<Box>();
      prepared.promise.catch(() => {});
      const starting: Wake = {
        prepared,
        waiters: 0,
        controller: signal ? new AbortController() : undefined,
        promise: this.exclusive(vmId, () => this.open(vmId, starting)).finally(() => {
          if (this.connecting.get(vmId) === starting) this.connecting.delete(vmId);
        }),
      };
      starting.promise.catch(prepared.reject);
      this.connecting.set(vmId, starting);
      wake = starting;
    }
    wake.waiters++;
    if (!signal || !wake.controller) return wake.promise;
    const leave = () => {
      wake.waiters--;
      if (!wake.waiters && !this.leased(vmId)) wake.controller?.abort();
    };
    signal.addEventListener("abort", leave, { once: true });
    return wake.promise.finally(() => signal.removeEventListener("abort", leave));
  }

  /**
   * The VM running and prepared, for OpenCode: it does not wait for T3, which the wake goes on starting meanwhile. What
   * the wake does until then goes to `detail`, and nothing after, so T3's steps never show.
   */
  async machine(vmId: string, detail?: (text: string) => void): Promise<Box> {
    const ready = this.prepared.has(vmId) && this.boxes.get(vmId);
    if (ready) return ready;
    // The wake goes straight on to T3 once prepared, before this stops listening, so nothing after that is passed on.
    const forward = (id: string, text: string) => {
      if (id === vmId && !this.prepared.has(vmId)) detail?.(text);
    };
    this.on("wakeDetail", forward);
    this.openCodeWakes.add(vmId);
    try {
      const wake = this.ensure(vmId);
      wake.catch(() => {});
      const preparing = this.connecting.get(vmId)?.prepared;
      if (preparing) return await preparing.promise;
      await wake;
      const box = this.boxes.get(vmId);
      if (!box) throw new Error(`VM ${vmId} is not awake.`);
      return box;
    } finally {
      this.off("wakeDetail", forward);
      this.openCodeWakes.delete(vmId);
    }
  }

  /** Whether OpenCode can use the VM now, without waking it. */
  machineReady(vmId: string) {
    return this.prepared.has(vmId) && this.boxes.has(vmId);
  }

  /** `ensure`, passing on what the wake is doing to `detail` while it runs, even when another caller started it. */
  private async ensureTelling(vmId: string, detail?: (text: string) => void, signal?: AbortSignal) {
    if (!detail) return this.ensure(vmId, signal);
    const forward = (id: string, text: string) => {
      if (id === vmId) detail(text);
    };
    this.on("wakeDetail", forward);
    try {
      return await this.ensure(vmId, signal);
    } finally {
      this.off("wakeDetail", forward);
    }
  }

  /**
   * Records the VM's own machine, for providers whose VMs each run on their own (AWS), in the background. Its prices can
   * change on every wake, such as a spot price or a new public address, and usage bills intervals at them (see usage.ts).
   * The VM takes the machine's name when it has one, so it shows as the instance the user knows.
   */
  private saveMachine(vmId: string, driver: Driver, sandboxId: string) {
    if (!driver.machine) return;
    void driver
      .machine(sandboxId)
      .then(({ name, ...machine }) => {
        if (!this.store.vm(vmId)) return;
        this.store.updateVm(vmId, name ? { ...machine, name } : machine);
        this.emit("changed");
      })
      .catch((error: unknown) => this.failed("read VM prices", error, { vmId, provider: driver.id }));
  }

  private async open(vmId: string, wake: Wake): Promise<Backend> {
    if (this.closed) throw new Error("VM Bridge is stopping.");
    const ready = this.backend(vmId);
    if (ready) {
      const box = this.boxes.get(vmId);
      if (box) wake.prepared.resolve(box);
      return ready;
    }
    const vm = this.store.vm(vmId);
    if (!vm) throw new Error(`VM ${vmId} does not exist.`);
    if (vm.state === "gone") throw new Error("This VM was removed from the provider. Start a new thread to get a new VM.");
    if (!vm.sandboxId) throw new Error(`VM ${vmId} was never created at the provider.`);
    // Asleep (or never started) until now, so nothing runs there that restarting T3, or putting it back to sleep, could interrupt.
    const wasAsleep = (vm.lastSleptAt ?? 0) >= (vm.lastConnectedAt ?? 0);
    // A reconnect or a previously queued capacity retry has its own reason to finish.
    if (!wasAsleep || this.waiting.has(vmId) || this.reclaimed.has(vmId)) wake.controller = undefined;
    const signal = wake.controller?.signal;
    // A just-created VM is already running. Even a queued cancellation must put it to sleep.
    if (vm.state !== "provisioning") signal?.throwIfAborted();
    if (wasAsleep) this.refuse();
    this.setState(vmId, "starting");
    this.emit("waking", vmId, wasAsleep);
    const started = performance.now();
    const watch = stopwatch("wake", vmId);
    let box: Box | undefined;
    // Looked up while the VM wakes. Awaited below; until then, a failed lookup must not count as unhandled. A VM that ran
    // T3 before keeps that version when the npm registry cannot be reached, rather than failing to wake.
    const version = this.t3Version().catch((error: unknown) => {
      if (vm.t3Version) return vm.t3Version;
      throw error;
    });
    version.catch(() => {});
    try {
      const driver = this.driver(vm.provider);
      this.emit("wakeDetail", vmId, `Waiting for ${providers[vm.provider].label}`);
      if (signal?.aborted) {
        box = this.boxes.get(vmId);
        signal.throwIfAborted();
      }
      const { sandboxId, checkpoint } = vm;
      const wakeAt = (size: VmShape) => driver.wake({ key: vm.id, size, labels: this.labels(), ports: vmPorts, sandboxId, checkpoint });
      const bigger = await this.wakeSize(vm);
      if (bigger) {
        try {
          box = await wakeAt(bigger);
          // The reason from its creation has the old size's price.
          this.store.updateVm(vmId, { size: bigger.id, reason: `Moved up to ${bigger.memoryGb} GB because its project needed more memory.` });
        } catch (error) {
          this.failed(`wake VM with ${bigger.memoryGb} GB`, error, { vmId, provider: vm.provider });
          this.notResized.add(vmId);
        }
      }
      box ??= await wakeAt(sizeOf(vm.provider, vm.size));
      watch.lap("provider wake");
      // Restoring a checkpoint makes a new sandbox. It holds the files now, so the checkpoint can go.
      if (box.id !== vm.sandboxId) {
        this.store.updateVm(vmId, { sandboxId: box.id, checkpoint: null });
        if (checkpoint) {
          // On record until it is deleted, so that the next sweep does it when this fails or VM Bridge stops before.
          this.store.retireSnapshot(vm.provider, checkpoint);
          await driver.deleteCheckpoint(checkpoint).then(
            () => this.store.forgetRetired(vm.provider, checkpoint),
            (error) => this.failed("delete snapshot", error, { vmId, provider: vm.provider }),
          );
        }
      }
      signal?.throwIfAborted();
      this.boxes.set(vmId, box);
      this.saveMachine(vmId, driver, box.id);
      if (wasAsleep && !(driver.keepsMemory?.(vm.checkpoint) ?? providers[vm.provider].features.keepsMemory)) this.restarted.add(box);
      const woken = box;
      // A T3 server still running from before VM Bridge restarted may be in the middle of a turn: then the idle sweep restarts it later.
      const backend = await this.connect(vm, box, await version, async (preview, descriptor) => {
        if (wasAsleep || !vm.t3Token) return true;
        const environmentId = descriptor ? (JSON.parse(descriptor) as { environmentId?: string }).environmentId : undefined;
        const shell = await new Backend(vmId, preview, vm.t3Token, this.openSocket, environmentId).json<Shell>("/api/orchestration/shell").catch(() => null);
        return Boolean(shell && !hasLiveWork(shell)) && !(await openCodeBusy(woken).catch(() => true));
      }, watch, wake);
      watch.done();
      this.touch(vmId);
      const durationMs = Math.round(performance.now() - started);
      this.traffic.record({ kind: "provider", operation: "wake VM", vmId, status: "ok", durationMs });
      // A reconnect to a VM that kept running is not a start.
      if (wasAsleep) this.store.recordVmEvent(this.store.vm(vmId) ?? vm, vm.lastConnectedAt === null ? "start" : "wake", durationMs);
      this.reclaimed.delete(vmId);
      if (this.waiting.delete(vmId)) {
        this.emit("back", vmId);
        this.emit("notice", { tag: vmId, title: `${this.store.vm(vmId)?.name ?? vm.name} is up`, body: "You can continue your work on it." });
      }
      return backend;
    } catch (error) {
      if (signal?.aborted && (box || isNoCapacity(error))) {
        // A provider wake can still return a replacement sandbox. Its ID is already on record.
        try {
          if (box) await this.sleepBox(vmId, this.driver(vm.provider), box);
          else this.boxes.delete(vmId);
          this.setState(vmId, "sleeping");
          this.emit("wakeFailed", vmId, "Wake cancelled.");
        } catch (sleepError) {
          this.setState(vmId, "error", message(sleepError));
          this.failed("sleep VM", sleepError, { vmId, provider: vm.provider });
          this.emit("wakeFailed", vmId, message(sleepError));
        }
        throw signal.reason;
      }
      this.failed("wake VM", error, { vmId, provider: vm.provider });
      const reason = isNoCapacity(error) ? `${error.message} ${error.hint}` : message(error);
      // For how likely the provider is to take the VM back (see spot-risk.ts): each time it took the machine back, once,
      // even when the warning was missed, and each time it had no machine to start, once per wait.
      if (isTakenBack(error) && !this.reclaimed.has(vmId)) {
        this.reclaimed.add(vmId);
        this.store.recordVmEvent(vm, "reclaim");
      } else if (isNoCapacity(error) && !isTakenBack(error) && !this.waiting.has(vmId)) this.store.recordVmEvent(vm, "no_capacity");
      else if (wasAsleep && !isNoCapacity(error)) this.store.recordVmEvent(vm, "failed");
      // Kept trying by `retryWaiting`. Any other failure ends the wait: a person asks again.
      if (isNoCapacity(error)) this.waiting.set(vmId, { at: Date.now(), tries: this.waiting.get(vmId)?.tries ?? 0 });
      else this.waiting.delete(vmId);
      // T3 failed after OpenCode started using the VM: it stays up for OpenCode, and the idle sweep puts it to sleep once
      // it has been idle as long as any failed VM.
      const usedByOpenCode = this.prepared.has(vmId) && (this.leased(vmId) || this.opencodes.has(vmId));
      if (!usedByOpenCode) this.prepared.delete(vmId);
      if (error instanceof SandboxError && error.code === "not_found") this.markGone(vmId);
      else {
        // Woken but unusable: put it back to sleep so it does not run, and bill, outside the idle sweep.
        if (box && wasAsleep && !usedByOpenCode) await this.sleepBox(vmId, this.driver(vm.provider), box).catch((sleepError) => this.failed("sleep VM", sleepError, { vmId, provider: vm.provider }));
        this.setState(vmId, "error", reason);
      }
      this.emit("wakeFailed", vmId, reason);
      throw error;
    }
  }

  /**
   * Installs what the VM needs, gives it the current sign-ins, and connects to its T3 server. A server
   * running from before with older sign-ins is restarted first when `idle` says nothing runs on it.
   */
  private async connect(
    vm: VmRow,
    box: Box,
    version: string,
    idle: (preview: Preview, descriptor: string | null) => Promise<boolean>,
    watch = stopwatch("connect", vm.id),
    wake?: Wake,
  ): Promise<Backend> {
    const signal = wake?.controller?.signal;
    signal?.throwIfAborted();
    // Resolve the provider URL while reading credentials and preparing the checkout.
    if (this.openCodeWakes.has(vm.id)) {
      const preview = this.openCodePreview(vm.provider, box);
      preview.catch(() => {});
      this.openCodePreviews.set(box, preview);
    }
    // Codex on this VM may have refreshed its own tokens while VM Bridge could not reach it. Refreshing here with the
    // refresh token that retired would fail, so take the VM's first. Otherwise `prepareVm` keeps the newer file.
    if (this.agents.codexDue()) {
      const codexAuth = await readCodexAuth(box);
      if (codexAuth) await this.agents.adoptCodex(codexAuth, vm.id);
      watch.lap("read Codex sign-in");
    }
    const credentials = await this.credentials(vm.provider);
    const fingerprint = credentialsFingerprint(credentials, this.store.encryption);
    this.emit("wakeDetail", vm.id, vm.t3Version && vm.t3Version !== version ? `Updating T3 to ${version}` : "Preparing the VM");
    signal?.throwIfAborted();
    // Woken for OpenCode on a VM it ran on before, so its files and sign-ins are there: it starts beside the preparing.
    const early = this.openCodeWakes.has(vm.id) && vm.opencodePassword && !this.opencodes.has(vm.id) ? this.openCodeFlight(vm.id, () => {}, box) : undefined;
    // A preview failure must not let cleanup race a command still writing to the VM.
    const preparing = prepareVm(box, version, credentials, fingerprint, signal);
    const previewing = box.preview(t3Port);
    previewing.catch(() => {});
    const setup = await preparing;
    signal?.throwIfAborted();
    const preview = await previewing;
    signal?.throwIfAborted();
    watch.lap("prepare VM, preview URL");
    if (setup.codexAuth) {
      await this.agents.adoptCodex(setup.codexAuth, vm.id);
      // A file VM Bridge did not adopt, such as another account's, is replaced after all.
      const ours = (await this.credentials(vm.provider)).codexAuthJson;
      if (ours && ours !== setup.codexAuth) await writeCodexAuth(box, ours);
      watch.lap("adopt Codex sign-in");
    }
    signal?.throwIfAborted();
    // Before T3 starts or VM Bridge sends it anything, so no agent on a woken VM runs with old skills.
    if (await this.syncSkills(vm.id, box, setup.skillsManifest)) watch.lap("sync skills");
    // The skills installer updates files in place. Let it finish, then stop before restarting anything.
    signal?.throwIfAborted();
    // A server still running an older T3 restarts into the one setup installed, as when its sign-ins changed.
    const running = setup.t3.descriptor ? (setup.t3.version ?? vm.t3Version) : null;
    const outdated = running !== null && running !== version;
    let restart = (vm.t3Credentials !== fingerprint || outdated) && (await idle(preview, setup.t3.descriptor));
    // OpenCode reads the env file only as it starts. The next request for it starts it again. One that cannot be stopped
    // would keep the old sign-ins, so T3 keeps them too: the VM still counts as behind, and a later sweep tries again.
    if (restart && vm.opencodePassword) {
      await early?.catch(() => {});
      this.opencodes.delete(vm.id);
      restart = await stopOpenCode(box).then(
        () => true,
        (error: unknown) => {
          this.failed("stop OpenCode", error, { vmId: vm.id, provider: vm.provider });
          return false;
        },
      );
    }
    signal?.throwIfAborted();
    // Ready for OpenCode, which starts while T3 does. After stopping OpenCode above, so that never stops one started now.
    this.prepared.add(vm.id);
    if (wake) {
      // From here OpenCode can already be using the VM, and T3 startup must finish.
      wake.controller = undefined;
      wake.prepared.resolve(box);
    }
    this.emit("prepared", vm.id);
    this.emit("wakeDetail", vm.id, "Starting T3");
    let server = await startT3(box, vm.t3Token, restart, setup.t3);
    watch.lap("start T3, session");
    if (server.descriptor.orchestrationProtocolVersion !== 2) {
      throw new Error(`T3 ${version} speaks orchestration protocol ${server.descriptor.orchestrationProtocolVersion}. VM Bridge supports 2.`);
    }
    if (restart && server.credentials !== fingerprint) this.unrestartable.set(vm.id, fingerprint);
    if (restart && server.version && server.version !== version) this.notUpdated.set(vm.id, version);
    let backend = new Backend(vm.id, preview, server.token, this.openSocket, server.descriptor.environmentId);
    this.emit("wakeDetail", vm.id, "Waiting for T3 to answer");
    try {
      try {
        await backend.connect();
      } catch (error) {
        if (!(error instanceof TokenRejected)) throw error;
        server = await startT3(box, null);
        backend = new Backend(vm.id, preview, server.token, this.openSocket, server.descriptor.environmentId);
        await backend.connect();
      }
      watch.lap("open T3 socket");
      this.emit("wakeDetail", vm.id, "Reading T3's settings");
      // The version the server runs, which stays the older one while a busy VM waits to restart.
      this.store.updateVm(vm.id, { t3Token: server.token, t3Version: server.version ?? version, t3Credentials: server.credentials, lastConnectedAt: Date.now() });
      await this.onConnect(vm.id, backend);
      watch.lap("read T3 config");
    } catch (error) {
      await backend.close();
      throw error;
    }
    const connected = backend;
    connected.onClose = () => this.disconnected(vm.id, connected);
    this.backends.set(vm.id, connected);
    this.setState(vm.id, "ready");
    this.emit("awake", vm.id);
    return connected;
  }

  /** True when an awake VM's T3 server runs with older sign-ins or variables than VM Bridge now gives out, or an older T3. */
  stale(vmId: string) {
    const vm = this.store.vm(vmId);
    if (!vm) return false;
    const latest = this.latest.get(vm.provider);
    return Boolean((latest && vm.t3Credentials !== latest && this.unrestartable.get(vmId) !== latest) || this.t3Update(vm));
  }

  /** True when a VM, awake or asleep, has yet to start T3 with the current sign-ins and variables. */
  behind(vm: VmRow) {
    const latest = this.latest.get(vm.provider);
    return Boolean(latest && vm.t3Credentials !== null && vm.t3Credentials !== latest);
  }

  /**
   * Restarts T3 on an awake VM whose sign-ins changed since it started, so its agents get the new ones, or that runs an
   * older T3 than VMs should. `idle` runs with the backend still connected and says whether nothing runs there; the
   * restart is also dropped when a request holds the VM. Streams it ends see a VM starting rather than a dropped
   * connection, and requests arriving meanwhile wait for it and use the new connection.
   */
  restart(vmId: string, idle: (backend: Backend) => Promise<boolean>) {
    return this.exclusive(vmId, async () => {
      const vm = this.store.vm(vmId);
      const backend = this.backend(vmId);
      const box = this.boxes.get(vmId);
      if (!vm || !backend || !box) return;
      const credentials = await this.credentials(vm.provider);
      const fingerprint = credentialsFingerprint(credentials, this.store.encryption);
      const update = this.t3Update(vm)?.version;
      if (vm.t3Credentials === fingerprint && !update) return;
      if (!(await idle(backend))) return;
      let version = vm.t3Version ?? (await this.t3Version());
      if (update) {
        // Installed while the old T3 still serves, so a failed install leaves the VM working as it was. Work may start
        // meanwhile, so whether it is idle is asked again after.
        this.installingT3.add(vmId);
        this.emit("changed");
        try {
          await prepareVm(box, update, credentials, fingerprint);
          version = update;
        } catch (error) {
          this.notUpdated.set(vmId, update);
          this.failed(`install T3 ${update}`, error, { vmId, provider: vm.provider });
        } finally {
          this.installingT3.delete(vmId);
          this.emit("changed");
        }
        if (version === vm.t3Version && vm.t3Credentials === fingerprint) return;
        if (!(await idle(backend))) return;
      }
      // Nothing may wait between this check and taking the backend away, or new work could start on a closing socket.
      if (this.leased(vmId)) return;
      const operation = version === vm.t3Version ? "restart T3 for new sign-ins or variables" : `update T3 to ${version}`;
      const started = performance.now();
      this.backends.delete(vmId);
      this.setState(vmId, "starting");
      await backend.close();
      try {
        await this.connect(vm, box, version, async () => true);
        this.traffic.record({ kind: "system", operation, vmId, status: "ok", durationMs: Math.round(performance.now() - started) });
      } catch (error) {
        this.setState(vmId, "error", message(error));
        this.traffic.record({ kind: "system", operation, vmId, status: "error" });
        this.emit("offline", vmId);
        throw error;
      }
    });
  }

  /** Writes the current sign-ins to every awake VM now. Git uses them at once; agents once T3 restarts. */
  async shareCredentials() {
    const awake = this.connected().flatMap((vmId) => {
      const box = this.boxes.get(vmId);
      return box ? [{ vmId, box }] : [];
    });
    // A VM's Codex may have refreshed its tokens since VM Bridge last saw them. Keep the newest before overwriting.
    for (const { vmId, box } of awake) {
      const current = await readCodexAuth(box);
      if (current) await this.agents.adoptCodex(current, vmId);
    }
    // One after another, as reading them can refresh the Codex sign-in.
    const byProvider = new Map<ProviderId, { credentials: VmCredentials; fingerprint: string }>();
    for (const provider of new Set(awake.flatMap(({ vmId }) => this.store.vm(vmId)?.provider ?? []))) {
      const credentials = await this.credentials(provider);
      byProvider.set(provider, { credentials, fingerprint: credentialsFingerprint(credentials, this.store.encryption) });
    }
    await Promise.all(
      awake.map(({ vmId, box }) =>
        this.exclusive(vmId, async () => {
          const vm = this.store.vm(vmId);
          const given = vm && byProvider.get(vm.provider);
          if (given && this.backend(vmId)) await writeCredentials(box, given.credentials, given.fingerprint);
        }).catch(() => this.traffic.record({ kind: "provider", operation: "write sign-ins", vmId, status: "error" })),
      ),
    );
  }

  /** The skills and instructions a VM should have now. */
  skillState(vm: VmRow) {
    return this.skills.state({ screen: hasScreen(vm.provider), memory: this.canGrow(vm) });
  }

  /**
   * Brings a VM's skills and instructions up to date. A VM that never had any, and still should not, is left alone.
   * `manifest` is the VM's skills manifest when the caller read it already. Returns whether anything changed on the VM.
   */
  private async syncSkills(vmId: string, box: Box, manifest?: string | null) {
    const vm = this.store.vm(vmId);
    if (!vm) return false;
    const state = this.skillState(vm);
    if (!state.skills.length && !state.instructions.length && !vm.skills) return false;
    const started = performance.now();
    let changed: boolean;
    try {
      changed = await syncSkills(box, state, (name) => this.skills.files(name), manifest);
      if (changed) this.traffic.record({ kind: "provider", operation: "sync skills", vmId, status: "ok", durationMs: Math.round(performance.now() - started) });
    } catch (error) {
      this.traffic.record({ kind: "provider", operation: "sync skills", vmId, status: "error" });
      throw error;
    }
    this.store.updateVm(vmId, { skills: state.fingerprint });
    return changed;
  }

  /**
   * Gives every awake VM the installed skills now, busy or not: they are only files, so nothing restarts and running
   * turns go on. Sleeping VMs get them when they wake, and VMs still waking get them before they connect.
   */
  async shareSkills() {
    await Promise.all(
      [...this.boxes.keys()].map((vmId) =>
        this.exclusive(vmId, async () => {
          const box = this.boxes.get(vmId);
          const vm = this.store.vm(vmId);
          if (!box || !vm || !this.backend(vmId) || vm.skills === this.skillState(vm).fingerprint) return;
          await this.syncSkills(vmId, box);
        }).catch(() => {}),
      ),
    );
    this.emit("changed");
  }

  private async sleepBox(vmId: string, driver: Driver, box: Box) {
    this.boxes.delete(vmId);
    this.prepared.delete(vmId);
    try {
      const { checkpoint } = await driver.sleep(
        box,
        (checkpoint) => this.store.updateVm(vmId, { checkpoint, lastSleptAt: Date.now() }),
        (checkpoint) => {
          // One saved before it in the same sleep failed.
          this.retireUnfinished(vmId, driver.id);
          this.store.saveSnapshot(vmId, "unfinished_checkpoint", checkpoint);
        },
      );
      this.store.updateVm(vmId, { checkpoint: checkpoint ?? null, lastSleptAt: Date.now() });
    } finally {
      this.retireUnfinished(vmId, driver.id);
      void this.bases.sweep(driver.id).catch(() => {});
    }
  }

  /** Has the next sweep delete a checkpoint that a failed or cut short sleep began to save, instead of it being billed forever. */
  private retireUnfinished(vmId: string, provider: ProviderId) {
    const checkpoint = this.store.snapshot<string>(vmId, "unfinished_checkpoint");
    if (!checkpoint) return;
    // Unless it was finished, and the VM sleeps as it.
    if (checkpoint !== this.store.vm(vmId)?.checkpoint) this.store.retireSnapshot(provider, checkpoint);
    this.store.saveSnapshot(vmId, "unfinished_checkpoint", null);
  }

  /** The T3 connection to an awake VM dropped on its own: reconnect, as nothing else would. */
  private disconnected(vmId: string, backend: Backend) {
    if (this.backends.get(vmId) !== backend) return;
    this.backends.delete(vmId);
    this.traffic.record({ kind: "system", operation: "VM disconnected", vmId, status: "error" });
    const state = this.store.vm(vmId)?.state;
    // Before the socket's streams end, so they wait for the VM to come back rather than end.
    if (state === "ready" || state === "busy") this.setState(vmId, "starting");
    this.emit("offline", vmId);
    if (state === "ready" || state === "busy") void this.reconnect(vmId);
  }

  /**
   * Reconnects to a VM whose T3 connection dropped, with short pauses between tries. When every try fails the VM is put
   * to sleep, so it does not keep running, and billing, while nothing can see or use it.
   */
  private async reconnect(vmId: string) {
    for (const pause of this.reconnectPausesMs) {
      await sleep(pause);
      const state = this.store.vm(vmId)?.state;
      // Stopping, removed, put to sleep, or reconnected by a request meanwhile.
      if (this.closed || !state || state === "sleeping" || state === "gone" || this.backend(vmId)) return;
      try {
        await this.ensure(vmId);
        return;
      } catch {
        // `open` marked the VM as failed with the reason. Try again.
      }
    }
    // Its machine is gone for now, such as a spot instance AWS took back: `retryWaiting` and `watchMachines` bring it back once they can.
    if (this.closed || this.backend(vmId) || this.waiting.has(vmId)) return;
    this.traffic.record({ kind: "system", operation: "Could not reconnect, sleeping VM", vmId, status: "error" });
    await this.sleep(vmId).catch(() => {});
  }

  private markGone(vmId: string) {
    this.prepared.delete(vmId);
    this.waiting.delete(vmId);
    this.reclaimed.delete(vmId);
    this.store.updateVm(vmId, { state: "gone", error: "The provider no longer has this VM." });
    this.store.removeVmFromProjects(vmId);
    this.emit("offline", vmId);
    this.emit("changed");
  }

  /**
   * Puts a VM to sleep. With `idle`, this is an idle sleep: `idle` runs with the backend still
   * connected and says whether the VM is still idle, and the sleep is also dropped when a request
   * holds the VM meanwhile. Once a sleep goes ahead, new requests wait for it and wake the VM again.
   * Resolves to whether this call put it to sleep: false when it was dropped, or the VM slept already.
   */
  sleep(vmId: string, idle?: (backend: Backend) => Promise<boolean>): Promise<boolean> {
    return this.exclusive(vmId, async () => {
      // Put to sleep, it no longer waits for a machine. The idle sweep leaves waiting VMs alone (see `waitingForMachine`).
      this.waiting.delete(vmId);
      this.reclaimed.delete(vmId);
      const vm = this.store.vm(vmId);
      const backend = this.backends.get(vmId);
      // A checkpoint means the sandbox is already gone, such as after a failed wake put the VM back to sleep.
      if (!vm?.sandboxId || vm.checkpoint || vm.state === "sleeping" || vm.state === "gone") return false;
      const started = performance.now();
      const driver = this.driver(vm.provider);
      const box = this.boxes.get(vmId) ?? (await driver.connect(vm.sandboxId));
      if (idle && backend?.open && !(await idle(backend))) return false;
      // Nothing may wait between this check and taking the backend away, or new work could start on a closing socket.
      if (idle && this.leased(vmId)) return false;
      this.backends.delete(vmId);
      // Not ready from here, so a wake asked for while the sleep finishes waits for it and wakes the VM again.
      this.prepared.delete(vmId);
      // Before the socket closes, so streams it ends see a VM going to sleep rather than a dropped connection.
      this.setState(vmId, "sleeping");
      await backend?.close();
      this.emit("offline", vmId);
      try {
        // Idle sleep already sampled the schedule. An explicit sleep must proceed even if the probe fails.
        if (!idle && vm.opencodePassword) {
          const at = await openCodeSchedule(box).catch(() => undefined);
          if (at !== undefined) this.store.saveSnapshot(vmId, "opencode_due", at);
        }
        await this.sleepBox(vmId, driver, box);
        this.emit("changed");
        const durationMs = Math.round(performance.now() - started);
        this.traffic.record({ kind: "provider", operation: "sleep VM", vmId, provider: vm.provider, status: "ok", durationMs });
        this.store.recordVmEvent(vm, "sleep", durationMs);
        return true;
      } catch (error) {
        this.setState(vmId, "error", message(error));
        this.failed("sleep VM", error, { vmId, provider: vm.provider });
        this.store.recordVmEvent(vm, "failed");
        throw error;
      }
    });
  }

  /** Whether the VM waits for its provider to have a machine for it, which `watchMachines` keeps trying. */
  waitingForMachine(vmId: string) {
    return this.waiting.has(vmId);
  }

  /**
   * Whether the VM is unreachable because its provider has no machine for it now or took it back, as opposed to asleep:
   * it comes back by itself (see `watchMachines`), so waking it for a message would only fail.
   */
  machineAway(vmId: string) {
    return !this.backend(vmId) && (this.waiting.has(vmId) || this.reclaimed.has(vmId));
  }

  /** Tries again to wake each VM the provider had no machine for, once its pause in `capacityPausesMs` is over. */
  retryWaiting(now = Date.now()) {
    for (const [id, { at, tries }] of this.waiting) {
      const pause = this.capacityPausesMs[tries] ?? this.capacityPausesMs.at(-1) ?? 0;
      if (now - at >= pause) this.retry(id, now, tries + 1);
    }
  }

  /**
   * Brings VMs back once their machine runs. A VM waiting for a machine is tried again at once. A sleeping VM whose
   * machine started without VM Bridge, as when the user starts an AWS instance or AWS starts again a spot instance it took
   * back, is connected to, so it shows as awake and the work interrupted on it goes on. The idle sweep puts it back to
   * sleep once idle.
   */
  async watchMachines(now = Date.now()) {
    // Only providers whose machines VM Bridge does not own can start without it.
    const watched = this.store.vms().filter((vm) => providers[vm.provider].existingMachines && (this.waiting.has(vm.id) || vm.state === "sleeping"));
    const running = new Set<string>();
    for (const provider of new Set(watched.map((vm) => vm.provider))) {
      const states = await this.driver(provider)
        .states(this.labels())
        .catch((error: unknown) => {
          this.failed("read VM states", error, { provider });
          return new Map<string, string>();
        });
      for (const [id, state] of states) if (state === "running") running.add(id);
    }
    for (const { id } of watched) {
      const vm = this.store.vm(id);
      if (!vm?.sandboxId || !running.has(vm.sandboxId)) continue;
      const waiting = this.waiting.get(id);
      if (!waiting && vm.state !== "sleeping") continue;
      // Put to sleep after the states were read: the machine seen running was still stopping.
      if ((vm.lastSleptAt ?? 0) >= now) continue;
      if (!waiting) this.traffic.record({ kind: "system", operation: "VM started outside VM Bridge, connecting", vmId: id, provider: vm.provider });
      this.retry(id, now, waiting?.tries ?? 0);
    }
  }

  private retry(id: string, now: number, tries: number) {
    // A wake, sleep or other change running now, or one that finished meanwhile.
    if (!this.store.vm(id)?.sandboxId || this.closed || this.locks.has(id) || this.connecting.has(id) || this.backend(id)) return;
    // Waiting, so the wake says it is back.
    this.waiting.set(id, { at: now, tries });
    void this.ensure(id).catch((error: unknown) => {
      // Refused before it reached the provider: nothing to wait for until someone asks again.
      if (error instanceof BudgetReached) this.waiting.delete(id);
    });
  }

  /**
   * Looks for awake VMs whose provider is about to take their machine back, as AWS does with a spot instance two minutes
   * ahead, and tells (`reclaiming`), so their threads are saved while the machine still runs. Nothing is stopped: T3
   * goes on with the interrupted turns once the machine is back (see `watchMachines`), which a stopped turn would not.
   */
  async watchReclaims() {
    const watched = this.connected().flatMap((vmId) => {
      const vm = this.store.vm(vmId);
      return vm?.sandboxId && !this.reclaimed.has(vmId) && this.driver(vm.provider).reclaiming ? [{ vm, sandboxId: vm.sandboxId }] : [];
    });
    for (const provider of new Set(watched.map(({ vm }) => vm.provider))) {
      const ours = watched.filter(({ vm }) => vm.provider === provider);
      const marked = await this.driver(provider)
        .reclaiming?.(ours.map(({ sandboxId }) => sandboxId))
        .catch(() => new Set<string>());
      for (const { vm, sandboxId } of ours) {
        if (!marked?.has(sandboxId) || this.reclaimed.has(vm.id)) continue;
        this.reclaimed.add(vm.id);
        this.store.recordVmEvent(vm, "reclaim");
        const label = providers[provider].label;
        this.traffic.record({ kind: "system", operation: `${label} takes the VM back in 2 minutes, saving its threads`, vmId: vm.id, provider });
        this.emit("reclaiming", vm.id);
        this.emit("notice", {
          tag: vm.id,
          title: `${label} is taking ${vm.name} back`,
          body: "In about 2 minutes. Its threads are saved, and its work goes on once it is back.",
        });
        this.emit("changed");
      }
    }
  }

  /**
   * OpenCode on an awake VM, started in its project's checkout on first use. It is never woken for: callers `ensure`
   * the VM first. A failed start is not kept, so the next request tries again.
   */
  async opencode(vmId: string, detail: (text: string) => void = () => {}): Promise<OpenCodeServer> {
    const cached = this.opencodes.get(vmId);
    if (cached instanceof Promise || (cached && !cached.expiring)) return cached;
    return this.openCodeFlight(vmId, detail);
  }

  /** The common request needs neither a wake nor a timer while the preview is valid. */
  readyOpenCode(vmId: string) {
    const server = this.opencodes.get(vmId);
    return server && !(server instanceof Promise) && this.machineReady(vmId) && !server.expiring ? server : null;
  }

  private openCodePreview(provider: ProviderId, box: Box) {
    const driver = this.driver(provider);
    return driver.preview ? driver.preview(box, opencodePort) : box.preview(opencodePort);
  }

  /** Starts OpenCode on the VM, or on `box` while it wakes, noted so later requests share it. A failed start is dropped. */
  private openCodeFlight(vmId: string, detail: (text: string) => void, box?: Box) {
    // Not under the VM's lock, which a wake holds until T3 answers. The lease keeps the VM from sleeping or restarting.
    const flight = this.exclusive(`opencode:${vmId}`, () => this.startOpenCode(vmId, detail, box));
    this.opencodes.set(vmId, flight);
    flight.then(
      (server) => {
        if (this.opencodes.get(vmId) === flight) this.opencodes.set(vmId, server);
      },
      () => {
        if (this.opencodes.get(vmId) === flight) this.opencodes.delete(vmId);
      },
    );
    return flight;
  }

  /**
   * OpenCode on an awake VM where it ran before, for reading it, else null. Unlike `opencode`, it never starts, installs
   * or waits for OpenCode, runs nothing on the VM and never takes a lease. Without a connection from an earlier use, as
   * after VM Bridge restarts, it makes one from a preview of OpenCode's port, which fails its requests while nothing listens.
   */
  async runningOpenCode(vmId: string): Promise<OpenCodeServer | null> {
    const box = this.machineReady(vmId) ? this.boxes.get(vmId) : undefined;
    if (!box) return null;
    const started = this.readyOpenCode(vmId);
    if (started) return started;
    const kept = await this.openCodeReaders.get(box)?.catch(() => null);
    if (kept && !kept.expiring) return kept;
    const vm = this.store.openCodeVm(vmId);
    const password = vm?.opencodePassword;
    if (!vm || !password) return null;
    const driver = this.driver(vm.provider);
    const reader = (driver.preview ? driver.preview(box, opencodePort) : box.preview(opencodePort)).then(
      (preview) => new OpenCodeServer(vmId, preview, password, this.openSocket),
    );
    this.openCodeReaders.set(box, reader);
    return reader.catch(() => null);
  }

  /** Drops what VM Bridge knows of a VM's OpenCode, such as after it stopped answering. The next request checks again. */
  forgetOpenCode(vmId: string, server: OpenCodeServer) {
    if (this.opencodes.get(vmId) === server) this.opencodes.delete(vmId);
  }

  private async startOpenCode(vmId: string, detail: (text: string) => void, waking?: Box): Promise<OpenCodeServer> {
    const vm = this.store.openCodeVm(vmId);
    const box = waking ?? (this.machineReady(vmId) ? this.boxes.get(vmId) : undefined);
    if (!vm || !box) throw new Error(`VM ${vmId} is not awake.`);
    // Failed scheduled starts must not keep an otherwise idle machine alive.
    const release = this.lease(vmId, { touch: false });
    const password = vm.opencodePassword ?? newToken();
    if (!vm.opencodePassword) this.store.updateVm(vmId, { opencodePassword: password });
    const started = performance.now();
    // Asked for once: a preview can expire, and a server made later asks again.
    const preview = this.openCodePreviews.get(box) ?? this.openCodePreview(vm.provider, box);
    this.openCodePreviews.delete(box);
    preview.catch(() => {});
    try {
      // OpenCode outlives VM Bridge, so after a restart it may run already: one request through the preview says so,
      // where the start program takes several. Not on a machine just woken from a sleep that ended it.
      // Only the first start after a boot without retained memory can assume the previous process is gone.
      const freshBoot = this.restarted.delete(box);
      if (vm.opencodePassword && !freshBoot) {
        const running = new OpenCodeServer(vmId, await preview, password, this.openSocket);
        if (await running.answers()) {
          this.touch(vmId);
          return running;
        }
      }
      // It starts in the first checkout this VM holds. Clients can work in any folder on the VM, such as another
      // repository's checkout or a worktree.
      const checkout =
        this.store
          .projects()
          .flatMap((project) => project.vms)
          .find((entry) => entry.vmId === vmId)?.checkoutPath ?? checkoutRoot;
      const state = await startOpenCode(box, password, checkout, detail, freshBoot);
      const server = new OpenCodeServer(vmId, await preview, password, this.openSocket, state === "deferred" ? Date.now() + 60_000 : undefined);
      if (state === "listening" && !(await server.answers())) throw new Error("OpenCode did not answer its startup check.");
      this.touch(vmId);
      this.traffic.record({ kind: "provider", operation: "start OpenCode", vmId, status: "ok", durationMs: Math.round(performance.now() - started) });
      return server;
    } catch (error) {
      this.traffic.record({ kind: "provider", operation: "start OpenCode", vmId, status: "error", reason: message(error) });
      throw error;
    } finally {
      release();
    }
  }

  /**
   * Whether an agent may be running in OpenCode on an awake VM now. Asks the VM, so callers ask only when the answer
   * matters. A VM that could not be asked counts as busy, as T3 counts when it cannot be asked.
   */
  async openCodeBusy(vmId: string) {
    const backend = this.backend(vmId);
    const box = backend && this.boxes.get(vmId);
    if (!box) return false;
    return openCodeBusy(box, (at) => {
      // Sleep detaches the backend before sampling timers. Ignore outstanding probes from the previous connection.
      if (this.backend(vmId) !== backend) return;
      if (this.store.snapshot<number>(vmId, "opencode_due") !== at) this.store.saveSnapshot(vmId, "opencode_due", at);
    }).catch(() => true);
  }

  /** Extends provider-side auto-stop timers while agents work. */
  async keepAlive(vmId: string) {
    const vm = this.store.vm(vmId);
    const box = this.boxes.get(vmId);
    if (vm && box) await this.driver(vm.provider).keepAlive(box);
  }

  /** Whether the provider is about to delete an awake VM for having run as long as it may (see `Driver.ending`). */
  async ending(vmId: string) {
    const vm = this.store.vm(vmId);
    const box = this.boxes.get(vmId);
    return Boolean(vm && box && (await this.driver(vm.provider).ending?.(box).catch(() => false)));
  }

  /** Deletes the VM at the provider. Its projects keep their other VMs, or get a new one next time. */
  destroy(vmId: string) {
    return this.exclusive(vmId, async () => {
      const vm = this.store.vm(vmId);
      if (!vm) return;
      this.backends.get(vmId)?.close();
      this.backends.delete(vmId);
      this.boxes.delete(vmId);
      this.prepared.delete(vmId);
      this.waiting.delete(vmId);
      this.reclaimed.delete(vmId);
      if (vm.sandboxId && vm.state !== "gone") await this.driver(vm.provider).destroy(vm.sandboxId);
      // A VM asleep as a checkpoint has no sandbox left, only the checkpoint.
      if (vm.checkpoint) await this.driver(vm.provider).deleteCheckpoint(vm.checkpoint);
      this.store.deleteVm(vmId);
      this.store.recordVmEvent(vm, "delete");
      this.traffic.record({ kind: "provider", operation: "delete VM", vmId, status: "ok" });
      // A replaced base snapshot this VM was made from may only now be deletable.
      void this.bases.sweep(vm.provider).catch(() => {});
      this.emit("offline", vmId);
      this.emit("changed");
    });
  }

  /** What the repository's rule asks for that can be had now. */
  private rule(url: string): { provider?: ProviderId; size?: VmSize } {
    const name = githubName(url)?.toLowerCase();
    const rule = name ? this.settings.get("repoRules").find((entry) => entry.repo.toLowerCase() === name) : undefined;
    // A rule naming a provider that was removed since falls back to the default.
    // So does one naming a provider still setting up.
    const provider = rule?.provider && this.settings.get("providers").includes(rule.provider) && !this.settingUp(rule.provider) ? rule.provider : undefined;
    return { provider, size: rule?.size ?? undefined };
  }

  /** Provider and size for a new VM holding this repository: its rule, else the defaults. */
  placement(url: string): { provider: ProviderId; size: VmSize } {
    const rule = this.rule(url);
    const provider = rule.provider ?? this.available();
    // A rule's size is for its provider, or the default provider when it names none, which can change since.
    const size = rule.size && hasSize(provider, rule.size) ? rule.size : this.defaultSize(provider);
    return { provider, size };
  }

  /** A VM of exactly this provider and size, new or shared. */
  private exactly(target: Target): Plan {
    // A VM on the user's own machine has no size to match: it is whatever the machine is.
    const anySize = providers[target.provider].existingMachines;
    return { targets: [target], shares: (vm) => vm.provider === target.provider && (anySize || vm.size === target.size) };
  }

  /**
   * Where a new VM goes. With "Pick the VM for me" on, every added provider is compared (see picker.ts), and with
   * ComputeSDK every one behind it. What the message asked for wins over the repository's rule, which wins over the
   * pick. The user's own machines (AWS) are used only when one of those names them: VM Bridge learns their price as they start.
   */
  private async plan(project: ProjectRow | null, wish: Wish = {}): Promise<Plan> {
    const usual = () => {
      if (project) return this.placement(project.url);
      const provider = this.available();
      return { provider, size: this.defaultSize(provider) };
    };
    if (!this.settings.get("pickVms")) return this.exactly(usual());
    const rule = project ? this.rule(project.url) : {};
    const named = wish.provider ?? rule.provider;
    if (named && providers[named].existingMachines) return this.exactly({ provider: named, size: this.defaultSize(named) });

    const allowed = (named ? [named] : this.settings.get("providers")).filter((provider) => !providers[provider].existingMachines && !this.settingUp(provider));
    const ruled = !wish.memoryGb && allowed.some((provider) => hasSize(provider, rule.size ?? "")) ? rule.size : undefined;
    const need = project && !ruled && !wish.memoryGb ? await this.need(project) : projectNeed(null, []);
    const wanted = (provider: ProviderId, sizes: VmShape[]) => {
      if (wish.memoryGb) return sizes.find((size) => size.memoryGb >= wish.memoryGb!);
      if (ruled) return sizes.find((size) => size.id === ruled);
      return fit(sizes, sizeOf(provider, this.defaultSize(provider)), need);
    };

    const offers: Offer[] = [];
    let builds = buildSeconds;
    let router: ProviderId | undefined;
    for (const provider of allowed) {
      const { sizes } = providers[provider];
      const driver = this.driver(provider);
      if (!driver.market) {
        const size = wanted(provider, sizes);
        const price = size && hourlyUsd(provider, size, this.settings.get("providerOptions")[provider]);
        if (price) offers.push({ provider, size, runningHourly: price.running, asleepHourly: price.asleep });
        continue;
      }
      router = provider;
      const market = await driver.market().catch((error: unknown) => this.failed("read prices", error, { provider }));
      if (!market) continue;
      builds = { ...builds, ...market.builds };
      for (const { id, name, hourly } of market.providers) {
        if (wish.at && wish.at !== name) continue;
        const size = wanted(provider, sizes.filter((entry) => hourly[entry.id] !== undefined));
        // Its VMs sleep as files, which cost next to nothing.
        if (size) offers.push({ provider, at: { id, name }, size, runningHourly: hourly[size.id]!, asleepHourly: 0 });
      }
    }

    const ranked = rank(offers, need.minGb, this.store.vmResults(), builds);
    const best = ranked.slice(0, bestTries);
    // One account can be the problem, such as one out of credit: then another provider's best is worth a try.
    const other = ranked.find((offer) => !best.some(({ provider }) => provider === offer.provider));
    const asked = wish.provider || wish.at || wish.memoryGb;
    const targets: Target[] = [...best, ...(other ? [other] : [])].map((offer, place) => {
      const resized = !ruled && offer.size.id !== this.defaultSize(offer.provider);
      const why = asked ? "You asked for this machine." : [mixReason(offer, place, offers.length), resized && need.why].filter(Boolean).join(" ");
      return { provider: offer.provider, size: offer.size.id, at: offer.at, reason: why || undefined };
    });
    // Last, whatever the router picks itself. Also when its prices could not be read.
    const size = router && !other && !wish.at && wanted(router, providers[router].sizes);
    if (router && size) targets.push({ provider: router, size: size.id });
    if (!targets.length) {
      if (asked) throw new Error("None of your providers has the machine this message asks for.");
      // Only the user's own machines, or every provider is still setting up.
      return this.exactly(usual());
    }
    // What the project needs, or as much of it as a new VM would have.
    const neededGb = Math.min(need.minGb, ranked[0]?.size.memoryGb ?? 0);
    return {
      targets,
      shares: (vm) => {
        if (!allowed.includes(vm.provider) || (wish.at && vm.machine !== wish.at)) return false;
        if (ruled) return vm.size === ruled;
        const least = wanted(vm.provider, providers[vm.provider].sizes);
        return Boolean(least && sizeOf(vm.provider, vm.size).memoryGb >= Math.max(least.memoryGb, neededGb));
      },
    };
  }

  /** The memory a project needs. Its files are only looked at until it was seen running. */
  private async need(project: ProjectRow) {
    const seen = this.store.projectMemory(project.id);
    return projectNeed(seen, seen ? [] : await this.paths(project).catch(() => []));
  }

  /** The machine a message asks for, when VM Bridge picks VMs. */
  private async wish(text: string | undefined): Promise<Wish | null> {
    if (!text || !this.settings.get("pickVms")) return null;
    const names = new Map<string, Wish>();
    for (const provider of this.settings.get("providers")) {
      const market = await this.driver(provider).market?.().catch(() => null);
      for (const { name } of market?.providers ?? []) names.set(name, { provider, at: name });
    }
    // After those behind ComputeSDK, so the user's own account at a provider comes first.
    for (const provider of this.settings.get("providers")) names.set(providers[provider].label, { provider });
    const request = machineRequest(text, [...names.keys()]);
    return request && { ...names.get(request.name ?? ""), memoryGb: request.memoryGb };
  }

  /**
   * The bigger size a sleeping VM should wake at, when its projects were seen to need more memory than it has. Never a
   * smaller one, and none for a VM a repository rule sizes.
   */
  private async wakeSize(vm: VmRow): Promise<VmShape | null> {
    if (!vm.checkpoint || !this.canGrow(vm) || this.notResized.has(vm.id)) return null;
    const current = sizeOf(vm.provider, vm.size);
    const minGb = Math.max(0, ...this.projectsOn(vm.id).map((project) => projectNeed(this.store.projectMemory(project.id), []).minGb));
    if (minGb <= current.memoryGb) return null;
    const market = await this.driver(vm.provider).market?.().catch(() => null);
    const hourly = market?.providers.find(({ name }) => name === vm.machine)?.hourly;
    const size = hourly && fit(providers[vm.provider].sizes.filter((entry) => hourly[entry.id] !== undefined), current, { minGb, halve: false, why: null });
    return size && size.memoryGb > current.memoryGb ? size : null;
  }

  private projectsOn(vmId: string) {
    return this.store.projects().filter((project) => project.vms.some((entry) => entry.vmId === vmId));
  }

  /** Whether a VM can get more memory by sleeping and waking (see `wakeSize`), which its agents may ask for. */
  canGrow(vm: VmRow) {
    if (!this.settings.get("pickVms") || !this.settings.get("providers").includes(vm.provider)) return false;
    if (sizeOf(vm.provider, vm.size).memoryGb >= mostGb || !this.driver(vm.provider).resizes?.()) return false;
    return !this.projectsOn(vm.id).some((project) => this.rule(project.url).size);
  }

  /**
   * Creates a VM at the first target that works, and returns its ID. All but the last must also wake, so that a provider
   * whose VMs do not come up is left for the next one. The last is left for the caller to wake, unless VM Bridge picks
   * and the caller has another way out (`discardOnError`): then no broken VM may be left behind.
   */
  private async createFirst(targets: Target[], progress: (detail: string) => void, options: PlacementOptions = {}): Promise<string> {
    const { signal } = options;
    const create = async (target: Target, discardOnError?: boolean) => {
      const { label, existingMachines } = providers[target.provider];
      progress(existingMachines ? `Starting one of your ${label} instances` : `Creating a VM on ${target.at?.name ?? label}`);
      return (await this.create({ ...target, signal, discardOnError })).id;
    };
    const last = options.discardOnError && this.settings.get("pickVms") ? undefined : targets.at(-1);
    const tried = last ? targets.slice(0, -1) : targets;
    // Every wake needs T3's version, which npm has, so without it no provider is to blame.
    if (tried.length) await this.t3Version();
    let failure: unknown;
    for (const target of tried) {
      let vmId: string | undefined;
      try {
        vmId = await create(target, true);
        await this.wakeFor(vmId, progress, options);
        return vmId;
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof BudgetReached) throw error;
        failure = error;
        // Made a moment ago and never up, so it holds nothing. Unless something else already waits for it.
        if (vmId && !this.leased(vmId) && !this.projectsOn(vmId).length) await this.destroy(vmId).catch((reason) => this.failed("delete VM", reason, { vmId, provider: target.provider }));
        this.traffic.record({ kind: "system", operation: `${target.at?.name ?? providers[target.provider].label} could not start a VM, trying the next choice`, status: "error" });
      }
    }
    if (!last) throw failure;
    return create(last, options.discardOnError);
  }

  /** Creates a VM outside of placing a project: on the default provider, or when VM Bridge picks, the best one for `projectId`. */
  async createAny(projectId?: string, options: PlacementOptions = {}) {
    const project = projectId && this.settings.get("pickVms") ? this.store.project(projectId) : null;
    return this.createFirst((await this.plan(project ?? null)).targets, () => {}, options);
  }

  /** A VM to read T3's configuration from when none is cached: any existing VM, or a new one. Concurrent callers share one. */
  any(): Promise<string> {
    const added = this.settings.get("providers");
    const vms = this.store.vms().filter((vm) => added.includes(vm.provider) && vm.state !== "gone" && vm.sandboxId);
    const awake = vms.find((vm) => this.backend(vm.id));
    if (awake) return Promise.resolve(awake.id);
    this.bootstrapping ??= (async () => {
      const vmId = vms[0]?.id ?? (await this.createAny());
      await this.ensure(vmId);
      return vmId;
    })().finally(() => (this.bootstrapping = undefined));
    return this.bootstrapping;
  }

  /**
   * The project's primary VM, creating, cloning and registering it as needed.
   * A VM without a project (such as the first one, started to read T3's configuration) is reused.
   */
  place(projectId: string, progress: (detail: string) => void = () => {}, options: PlacementOptions = {}): Promise<string> {
    // Cancellable callers take their own turn under the project lock. A cancelled clone cannot
    // abort another caller's placement, and the next caller reuses any finished checkout.
    const place = () => this.placePrimary(projectId, progress, options);
    if (options.signal) return this.exclusive(`project:${projectId}`, place);
    const key = options.forOpenCode ? `opencode:${projectId}` : projectId;
    let flight = this.placing.get(key);
    if (!flight) {
      flight = this.exclusive(`project:${projectId}`, place).finally(() => this.placing.delete(key));
      this.placing.set(key, flight);
    }
    return flight;
  }

  /**
   * The VM a new top-level thread of this project runs on (see `choose`): one of the project's VMs with
   * room, waking it if it sleeps, else another VM like the primary (one with room, or a new one; see `addVm`), else the
   * least loaded one with a notice.
   * Threads already running never move. `placed` runs before the next placement for this project starts,
   * so it can count the thread toward that VM's load before T3 reports it.
   */
  placeThread(
    projectId: string,
    options: PlacementOptions & {
      /** Only these VMs, as when the thread starts from a branch only they have, unless none of them can take it. */
      only?: ReadonlySet<string>;
      /** The thread's first message, which can ask for a machine. Read here only, never kept. */
      message?: string;
      placed: (vmId: string) => void;
      progress: (detail: string) => void;
    },
  ): Promise<ThreadPlacement> {
    const { only, message: text, placed, progress, forOpenCode, signal } = options;
    return this.exclusive(`project:${projectId}`, async () => {
      // A thread that starts from a branch only some VMs have goes there, whatever it asks for.
      let wish = only ? null : await this.wish(text);
      let unmet: string | null = null;
      const primary = await this.placePrimary(projectId, progress, wish ? { ...options, discardOnError: true } : options, wish).catch((error: unknown) => {
        signal?.throwIfAborted();
        if (!wish || error instanceof BudgetReached) throw error;
        wish = null;
        unmet = unmetWish;
        return this.placePrimary(projectId, progress, options);
      });
      // VMs that failed to wake or set up during this placement.
      const failed = new Set<string>();
      for (;;) {
        signal?.throwIfAborted();
        const project = this.project(projectId);
        const wished = wish && (await this.plan(project, wish).catch(() => null));
        const choice = this.threadChoice(project, primary, failed, only, wished?.shares);
        if (wish && (!wished || !choice)) {
          wish = null;
          unmet = unmetWish;
          continue;
        }
        if (!choice) throw new Error("None of this project's VMs could start, and VM Bridge could not add one.");
        if (choice.kind === "create") {
          let vmId: string | undefined;
          try {
            vmId = await this.addVm(project, progress, wished ?? (await this.planLike(project, primary)), { ...options, discardOnError: true });
            await this.setUp(vmId, projectId, progress, options);
            signal?.throwIfAborted();
            this.overflowFailedAt.delete(projectId);
            placed(vmId);
            return { vmId, notice: unmet };
          } catch (error) {
            signal?.throwIfAborted();
            if (wish && !(error instanceof BudgetReached)) {
              wish = null;
              unmet = unmetWish;
            } else this.overflowFailedAt.set(projectId, Date.now());
            if (vmId) failed.add(vmId);
            this.traffic.record({ kind: "system", operation: `add a VM for ${project.title}: ${message(error)}`, vmId, status: "error" });
            continue;
          }
        }
        const { vmId } = choice.load;
        const ready = forOpenCode ? this.machineReady(vmId) : choice.load.awake;
        if (!ready || !project.vms.find((entry) => entry.vmId === vmId)?.checkoutPath) {
          try {
            await this.setUp(vmId, projectId, progress, options);
          } catch (error) {
            signal?.throwIfAborted();
            // Nothing to fall back to from the primary: fail the launch as before. A spent budget refuses every wake.
            if (vmId === primary || error instanceof BudgetReached) throw error;
            failed.add(vmId);
            continue;
          }
        }
        signal?.throwIfAborted();
        placed(vmId);
        return { vmId, notice: unmet ?? (choice.room ? null : busyNotice(choice.load)) };
      }
    });
  }

  /** Another VM for a project with none to spare: one like its primary, or when VM Bridge picks, the best one now. */
  private planLike(project: ProjectRow, primary: string): Plan | Promise<Plan> {
    if (this.settings.get("pickVms")) return this.plan(project);
    const like = this.store.vm(primary);
    return this.exactly(like && !this.settingUp(like.provider) ? { provider: like.provider, size: like.size } : this.placement(project.url));
  }

  /**
   * Where `placeThread` puts a new thread now: one of the project's VMs (`failed` left out), or a new one. With `fits`,
   * the thread asked for a machine, and only VMs that are one count.
   */
  private threadChoice(project: ProjectRow, primary: string, failed: ReadonlySet<string>, only?: ReadonlySet<string>, fits?: Plan["shares"]) {
    const vms = project.vms.flatMap(({ vmId }) => {
      const vm = this.store.vm(vmId);
      return vm && vm.state !== "gone" && !failed.has(vmId) && (!fits || fits(vm)) ? [vm] : [];
    });
    const holders = only ? vms.filter((vm) => only.has(vm.id)) : [];
    const loads = (holders.length ? holders : vms).map(this.load);
    const retryAt = fits ? -Infinity : (this.overflowFailedAt.get(project.id) ?? -Infinity) + overflowRetryMs;
    const full = !this.settings.get("pickVms") && this.full(this.store.vm(primary)?.provider);
    // A new VM would not have the branch either.
    const canCreate = !holders.length && project.vms.length < maxVmsPerProject && Date.now() >= retryAt && !full;
    return choose(loads, canCreate);
  }

  /**
   * The VM a new thread of this project would go to now, for waking it early: the primary while it still needs the
   * project set up, else the one `placeThread` would choose. Null when placement would add a VM, or there is no project.
   */
  nextThreadVm(projectId: string): string | null {
    const project = this.store.project(projectId);
    const primary = project && primaryVm(project);
    if (!project || !primary) return null;
    if (!primary.checkoutPath) return primary.vmId;
    const choice = this.threadChoice(project, primary.vmId, new Set());
    return choice?.kind === "use" ? choice.load.vmId : null;
  }

  private project(projectId: string): ProjectRow {
    const project = this.store.project(projectId);
    if (!project) throw new Error("Unknown project.");
    return project;
  }

  private async placePrimary(projectId: string, progress: (detail: string) => void, options: PlacementOptions, wish?: Wish | null): Promise<string> {
    const { signal } = options;
    signal?.throwIfAborted();
    const project = this.project(projectId);
    const primary = primaryVm(project);
    if (primary?.checkoutPath) {
      options.onCommit?.();
      return primary.vmId;
    }
    const vmId = primary?.vmId ?? (await this.addVm(project, progress, await this.plan(project, wish ?? {}), options));
    await this.setUp(vmId, projectId, progress, options);
    return vmId;
  }

  /**
   * Gives a project another VM: one its plan shares that has room (see `roomiest`), whichever repositories it already
   * holds, else a new one. Repositories share VMs so a VM's memory and CPUs are not left idle.
   * When no new VM can be made, such as when every AWS instance picked is in use, it shares one of them anyway.
   */
  private async addVm(project: ProjectRow, progress: (detail: string) => void, { targets, shares }: Plan, options: PlacementOptions): Promise<string> {
    const { signal } = options;
    const candidates = this.store
      .vms()
      .filter(
        (vm) =>
          shares(vm) &&
          vm.state !== "gone" &&
          vm.state !== "error" &&
          vm.sandboxId &&
          !project.vms.some((entry) => entry.vmId === vm.id),
      );
    const loads = candidates.map(this.load);
    let vmId = roomiest(loads)?.vmId;
    // Every machine picked is in use: share the least busy VM rather than ask for one that cannot start.
    const busy = choose(loads, false);
    if (!vmId && busy?.kind === "use" && this.full(targets[0]?.provider)) vmId = busy.load.vmId;
    if (!vmId) {
      try {
        vmId = await this.createFirst(targets, progress, { ...options, discardOnError: options.discardOnError || loads.length > 0 });
      } catch (error) {
        signal?.throwIfAborted();
        // The least loaded VM there is, busy or asleep, rather than none. A spent budget refuses every VM.
        if (busy?.kind !== "use" || error instanceof BudgetReached) throw error;
        vmId = busy.load.vmId;
      }
    }
    if (candidates.some((vm) => vm.id === vmId)) progress(`Using ${this.store.vm(vmId)?.name}`);
    signal?.throwIfAborted();
    // Under the project lock, a cancellable placement can wait to publish its new link until
    // the checkout is ready. A cancelled attempt must not leave an empty primary behind.
    if (!signal) {
      this.store.addProjectVm(project.id, vmId);
      this.emit("changed");
    }
    return vmId;
  }

  async prepareLinkedProject(vmId: string, projectId: string) {
    await this.exclusive(`project:${projectId}`, async () => {
      if (!this.project(projectId).vms.some((entry) => entry.vmId === vmId)) this.store.addProjectVm(projectId, vmId);
      await this.setUp(vmId, projectId, () => {});
    });
  }

  /** Wakes a VM for a new thread. For OpenCode it waits only until the VM is prepared, and returns no connection to T3. */
  private async wakeFor(vmId: string, progress: (detail: string) => void, { signal, detail, forOpenCode }: PlacementOptions): Promise<Backend | undefined> {
    if (forOpenCode) {
      if (!this.machineReady(vmId)) progress(this.wakeStep(vmId));
      await this.machine(vmId, detail);
      return undefined;
    }
    const step = this.backend(vmId) ? undefined : this.wakeStep(vmId);
    // Register our interest before publishing progress, which can synchronously cancel this wake.
    const waking = this.ensureTelling(vmId, detail, signal);
    if (step) progress(step);
    const backend = await waking;
    signal?.throwIfAborted();
    return backend;
  }

  /**
   * Wakes one of a project's VMs and makes sure it holds the checkout and T3 knows the project. For OpenCode, T3 learns
   * of a new checkout once it answers.
   */
  private async setUp(vmId: string, projectId: string, progress: (detail: string) => void, options: PlacementOptions = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const project = this.project(projectId);
    const backend = await this.wakeFor(vmId, progress, options);
    const existing = project.vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (existing) {
      // Cloned for OpenCode before T3 answered, then VM Bridge restarted before telling T3: tell it now.
      if (backend) await this.registered(vmId, project, existing, backend, options);
      return;
    }
    const release = this.lease(vmId);
    const checkoutPath = this.reserveCheckout(vmId, project);
    signal?.addEventListener("abort", release, { once: true });
    try {
      progress("Cloning the repository");
      signal?.throwIfAborted();
      await this.clone(vmId, project, checkoutPath, signal);
      signal?.throwIfAborted();
      if (backend) {
        progress("Registering the project with T3");
        await this.registered(vmId, project, checkoutPath, backend, {
          signal,
          onCommit: () => {
            // Even if the launch goes away, hold the VM through the POST and record its checkout.
            signal?.removeEventListener("abort", release);
            options.onCommit?.();
          },
        });
      } else {
        void this.ensure(vmId)
          .then((started) => this.registered(vmId, project, checkoutPath, started))
          .catch((error: unknown) => this.failed("register project", error, { vmId, provider: this.store.vm(vmId)?.provider }));
      }
      if (signal && !project.vms.some((entry) => entry.vmId === vmId)) this.store.addProjectVm(projectId, vmId);
      this.store.setCheckout(projectId, vmId, checkoutPath);
      this.emit("changed");
      signal?.throwIfAborted();
    } finally {
      this.checkoutsInFlight.delete(`${vmId}:${checkoutPath}`);
      signal?.removeEventListener("abort", release);
      release();
    }
  }

  /**
   * The folder a project's checkout goes in on a VM, held until it is recorded. Repositories share VMs, so one named like
   * another already there, or being cloned there now, goes in under its owner's name too. Picked and held in one step,
   * so two placements at once cannot both pick the same folder.
   */
  private reserveCheckout(vmId: string, project: ProjectRow) {
    const used = new Set(
      this.store
        .projects()
        .filter((other) => other.id !== project.id)
        .flatMap((other) => other.vms.filter((entry) => entry.vmId === vmId).map((entry) => entry.checkoutPath)),
    );
    const name = repoName(project.url);
    const owner = URL.parse(project.url)?.pathname.split("/").filter(Boolean).at(-2);
    const names = owner ? [name, `${owner}-${name}`] : [name];
    const path = [...names, `${name}-${project.id}`]
      .map((folder) => `${checkoutRoot}/${folder}`)
      .find((candidate) => !used.has(candidate) && !this.checkoutsInFlight.has(`${vmId}:${candidate}`))!;
    this.checkoutsInFlight.add(`${vmId}:${path}`);
    return path;
  }

  /** `register`, once per VM and project while VM Bridge runs, shared by everyone asking at once. */
  private registered(vmId: string, project: ProjectRow, checkoutPath: string, backend: Backend, options: PlacementOptions = {}): Promise<void> {
    const key = `${vmId}:${project.id}`;
    let done = this.registrations.get(key);
    if (done) options.onCommit?.();
    else {
      done = this.register(backend, project, checkoutPath, options);
      done.catch(() => this.registrations.delete(key));
      this.registrations.set(key, done);
    }
    return done;
  }

  /**
   * Makes a worktree on a new `opencode/<name>` branch in the project's checkout on this awake VM, from origin's `base`
   * when it has that branch, else origin's default branch. Returns the branch it started from.
   */
  async worktree(vmId: string, projectId: string, base: string | null): Promise<{ name: string; path: string; branch: string; base: string }> {
    const box = this.boxes.get(vmId);
    const checkout = this.project(projectId).vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (!box || !checkout) throw new Error(`VM ${vmId} is not ready.`);
    const name = randomBytes(4).toString("hex");
    const path = worktreePath(checkout, name);
    const branch = `opencode/${name}`;
    const named = base ? `git rev-parse --verify --quiet ${quote(`refs/remotes/origin/${base}`)} >/dev/null && base=${quote(base)}` : "";
    const release = this.lease(vmId);
    try {
      const used = await runProgram(
        box,
        `. ${checkoutRoot}/.vmbridge/env
cd ${quote(checkout)}
GIT_TERMINAL_PROMPT=0 git fetch --quiet origin
base=""
${named}
[ -n "$base" ] || base="$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||')"
[ -n "$base" ] || base="$(git rev-parse --abbrev-ref HEAD)"
mkdir -p ${quote(path.slice(0, path.lastIndexOf("/")))}
git worktree add --quiet -b ${quote(branch)} ${quote(path)} "origin/$base" >&2
${fixWorktreeLinks(quote(checkout), quote(path))}
printf '%s' "$base"`,
        "Making a worktree",
      );
      return { name, path, branch, base: used };
    } finally {
      release();
    }
  }

  /** The step a wake shows, such as "Waking vm-3f2a1c on Daytona". */
  private wakeStep(vmId: string) {
    const vm = this.store.vm(vmId);
    return `${vm?.state === "sleeping" ? "Waking" : "Starting"} ${vm ? `${vm.name} on ${providers[vm.provider].label}` : "the VM"}`;
  }

  /**
   * Finds a worktree `worktree` made, to open it again, on `vmId` when VM Bridge noted where it is. Otherwise it looks
   * on the project's awake VMs first, then wakes the others in turn. Answers its VM and branch.
   *
   * With `openCode`, the noted VM's OpenCode, started as soon as the VM is ready, answers whether the folder is there in
   * one request, where a program on the VM takes several. Its answer has no branch (null). The program still runs,
   * unawaited, to mend the worktree's links after a wake and note its branch.
   */
  async findWorktree(
    projectId: string,
    name: string,
    progress: (detail: string) => void,
    detail?: (text: string) => void,
    vmId?: string,
    openCode?: (vmId: string) => Promise<OpenCodeServer>,
  ): Promise<{ vmId: string; path: string; branch: string | null }> {
    const project = this.project(projectId);
    const entries = project.vms.filter((entry) => {
      const state = this.store.vm(entry.vmId)?.state;
      return entry.checkoutPath && state !== "gone" && state !== "error" && (!vmId || entry.vmId === vmId);
    });
    const awake = entries.filter((entry) => this.machineReady(entry.vmId));
    const asleep = entries.filter((entry) => !this.machineReady(entry.vmId));
    for (const entry of worktreeName.test(name) ? [...awake, ...asleep] : []) {
      if (!this.machineReady(entry.vmId)) progress(vmId ? this.wakeStep(entry.vmId) : `Waking ${this.store.vm(entry.vmId)?.name ?? entry.vmId} to look for it`);
      const box = await this.machine(entry.vmId, detail);
      const path = worktreePath(entry.checkoutPath!, name);
      const find = () => {
        const release = this.lease(entry.vmId);
        return runProgram(box, findWorktreeProgram(entry.checkoutPath!, name), "Opening the worktree")
          .then((branch) => branch.trim())
          .finally(release);
      };
      if (vmId && openCode) {
        const there = await openCode(entry.vmId)
          .then((server) => server.hasFolder(path))
          .catch(() => null);
        if (there === false) break;
        if (there) {
          void find()
            .then((branch) => {
              if (branch) this.store.setOpenCodeWorktreeBranch(projectId, name, branch);
            })
            .catch((error: unknown) => this.failed("open worktree", error, { vmId: entry.vmId }));
          return { vmId: entry.vmId, path, branch: null };
        }
      }
      const branch = await find();
      if (branch) return { vmId: entry.vmId, path, branch };
    }
    throw new WorktreeGone(`No worktree ${name} on ${project.title}'s VMs. It may have been removed.`);
  }

  /**
   * The worktrees `worktree` made that are on this VM, read from the VM itself, or null when it is not awake. Links git
   * cannot follow are mended on the way (see `fixWorktreeLinks`).
   */
  async worktreesOn(vmId: string, projectId: string): Promise<{ name: string; branch: string; changedAt: number }[] | null> {
    const box = this.machineReady(vmId) ? this.boxes.get(vmId) : undefined;
    const checkout = this.project(projectId).vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (!box || !checkout) return null;
    const release = this.lease(vmId);
    try {
      const lines = (await runProgram(box, listWorktreesProgram(checkout), "Listing worktrees", 30_000)).split("\n");
      return lines.flatMap((line) => {
        const [name = "", branch = "", changed = ""] = line.split("\t");
        return worktreeName.test(name) && branch ? [{ name, branch, changedAt: Number(changed) * 1000 || Date.now() }] : [];
      });
    } finally {
      release();
    }
  }

  /**
   * What the sidebar shows of a worktree, read on its VM: its branch, how far that is from origin's copy of `base`
   * (fetched at most every few minutes) and the dev servers started in it. Null while the VM is asleep or when the
   * worktree is gone. It holds no lease and notes no activity: the sidebar asks every minute, and that must not keep an
   * idle VM awake.
   */
  async worktreeState(vmId: string, projectId: string, name: string, base: string | null): Promise<WorktreeState | null> {
    const box = this.machineReady(vmId) ? this.boxes.get(vmId) : undefined;
    const checkout = this.project(projectId).vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (!box || !checkout || !worktreeName.test(name)) return null;
    const key = `${vmId}/${name}`;
    const fetch = Date.now() - (this.baseFetchedAt.get(key) ?? 0) > baseFetchMs;
    if (fetch) this.baseFetchedAt.set(key, Date.now());
    return readWorktreeState(await runProgram(box, worktreeStateProgram(checkout, name, base, fetch), "Reading a worktree's state", 30_000));
  }

  /**
   * A provider preview of the dev server on `port` on an awake VM, through the VM's relay (see `devRelayProgram`), or
   * null while the VM sleeps or OpenCode never ran on it, as the relay answers only with its password. A preview is
   * kept for the machine it was made on, which a wake replaces, until a minute before it expires. A page's first load
   * asks for many files at once, and they share one preview.
   */
  async portPreview(vmId: string, port: number): Promise<Preview | null> {
    const vm = this.store.vm(vmId);
    const box = this.machineReady(vmId) ? this.boxes.get(vmId) : undefined;
    if (!vm?.opencodePassword || !box) return null;
    const driver = this.driver(vm.provider);
    const kept = this.relayPreviews.get(box);
    // A preview made before the provider's key changed may carry a key the provider no longer accepts.
    let preview = kept?.driver === driver ? await kept.preview.catch(() => null) : null;
    if (!preview || (preview.expiresAt !== undefined && preview.expiresAt - Date.now() < 60_000)) {
      // Another request may have started a new one while this waited.
      let making = this.relayPreviews.get(box);
      if (!making || making === kept || making.driver !== driver) {
        const made = {
          driver,
          preview: runProgram(box, devRelayProgram, "Relaying dev servers", 15_000).then(() =>
            driver.preview ? driver.preview(box, devRelayPort) : box.preview(devRelayPort),
          ),
        };
        this.relayPreviews.set(box, made);
        made.preview.catch(() => {
          if (this.relayPreviews.get(box) === made) this.relayPreviews.delete(box);
        });
        making = made;
      }
      preview = await making.preview;
    }
    return { ...preview, headers: { ...preview.headers, [devRelayHeaders.port]: String(port), [devRelayHeaders.password]: vm.opencodePassword } };
  }

  /**
   * Removes a worktree `worktree` made once nothing in it would be lost (see `removeWorktreeProgram`). It stays while an
   * OpenCode agent runs on the VM, which may be working in it, and when the VM is asleep, which is not worth waking for.
   * Answers whether it is gone, and the branch a kept one is on when the VM said.
   */
  async removeWorktree(vmId: string, projectId: string, name: string): Promise<{ removed: boolean; branch?: string }> {
    const box = this.boxes.get(vmId);
    const checkout = this.project(projectId).vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (!box || !checkout || !worktreeName.test(name)) return { removed: false };
    const release = this.lease(vmId);
    try {
      if (await openCodeBusy(box)) return { removed: false };
      const answer = await runProgram(box, removeWorktreeProgram(checkout, name), "Removing a worktree");
      if (answer === "removed") return { removed: true };
      return { removed: false, branch: answer.replace(/^kept ?/, "").trim() || undefined };
    } finally {
      release();
    }
  }

  /** Clones the project into `path` (see `cloneProgram`). */
  private async clone(vmId: string, project: ProjectRow, path: string, signal?: AbortSignal) {
    const box = this.boxes.get(vmId);
    if (!box) throw new Error(`VM ${vmId} is not connected.`);
    const staging = `${root}/clone-${crypto.randomUUID()}`;
    const command = `set -eu\n. ${root}/env\n${cloneProgram(project.url, path, project.branch, staging)}`;
    try {
      const result = await box.run(command, { timeoutMs: 10 * 60_000, signal });
      signal?.throwIfAborted();
      if (result.ok) return;
      const output = result.stderr.slice(-400);
      if (/not found|could not read|authentication|403|404/i.test(output)) {
        throw new Error("The VM could not read this repository. Check GitHub access in the VM Bridge dashboard.");
      }
      throw new Error(`Cloning failed: ${output}`);
    } finally {
      // A provider kill can bypass the shell's EXIT trap. Never remove a published checkout.
      if (signal?.aborted) await box.run(`rm -rf -- ${quote(staging)}`, { timeoutMs: 30_000 }).catch(() => {});
    }
  }

  private async register(backend: Backend, project: ProjectRow, checkoutPath: string, { signal, onCommit }: PlacementOptions) {
    signal?.throwIfAborted();
    const { projects } = await backend.json<{ projects: { id: string }[] }>("/api/projects", {
      signal: signal && AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    signal?.throwIfAborted();
    onCommit?.();
    if (projects.some((p) => p.id === project.id)) return;
    const response = await backend.http("/api/projects/mutate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "project.create",
        commandId: crypto.randomUUID(),
        projectId: project.id,
        title: project.title,
        workspaceRoot: checkoutPath,
      }),
    });
    if (!response.ok) throw new Error(`T3 refused to register the project (${response.status}).`);
  }

  /**
   * Deletes VMs at the provider that carry this bridge's label but that VM Bridge has no record of, such as one whose
   * create returned after VM Bridge stopped, and drops VMs whose create never finished. Only a sandbox whose key is one
   * VM Bridge gives its VMs or build VMs is touched, and none that an operation running now may still record.
   * Concurrent callers share one check. It is also a cheap test of the provider's key, so a success clears an earlier
   * failure from Setup.
   */
  reconcile(provider: ProviderId): Promise<void> {
    let flight = this.reconciling.get(provider);
    if (!flight) {
      const operation = "look for untracked VMs";
      flight = this.findUntracked(provider)
        .then(
          () => {
            this.reconciledAt.set(provider, Date.now());
            this.traffic.record({ kind: "provider", operation, provider, status: "ok" });
          },
          (error) => this.failed(operation, error, { provider }),
        )
        .finally(() => {
          this.reconciling.delete(provider);
          // The provider's flag in Accounts comes with the overview.
          this.emit("changed");
        });
      this.reconciling.set(provider, flight);
    }
    return flight;
  }

  /** `reconcile` for providers whose VMs sleep as checkpoints, so that a sandbox a sleep failed to delete is not billed for long. */
  async reconcileSleeping() {
    const asleep = this.store.vms().filter((vm) => vm.checkpoint);
    await Promise.all([...new Set(asleep.map((vm) => vm.provider))].map((provider) => this.reconcile(provider)));
  }

  private async findUntracked(provider: ProviderId) {
    const driver = this.driver(provider);
    const labels = this.labels();
    const listed = await driver.list(labels);
    for (const sandbox of listed) {
      // Checked here too, so a provider that ignored the filter cannot hand over another bridge's or anyone's machines.
      if (sandbox.labels.vmbridge !== labels.vmbridge || !sandbox.key) continue;
      const owner = vmKey.exec(sandbox.key)?.[1];
      if (!owner && !buildKey.test(sandbox.key)) continue;
      // Read now, not before listing, so a create or wake that finished meanwhile counts. A VM asleep as a checkpoint has
      // no sandbox: one still there is what its sleep failed to delete, and is billed.
      if (this.store.vms().some((vm) => vm.sandboxId === sandbox.id && !vm.checkpoint)) continue;
      if (owner && this.locks.has(owner)) continue;
      if (!owner && (this.bases.running(provider) || this.store.builders(provider).some((base) => base.builder === sandbox.id))) continue;
      try {
        await driver.destroy(sandbox.id);
        console.log(`[reconcile ${provider}] deleted untracked VM ${sandbox.id}`);
        this.traffic.record({ kind: "provider", operation: "delete untracked VM", provider, status: "ok" });
      } catch (error) {
        this.failed("delete untracked VM", error, { provider });
      }
    }
    // A create cut short by a restart. Any VM it made at the provider was deleted above, or is retried next time.
    for (const vm of this.store.vms()) {
      if (vm.provider !== provider || vm.state !== "provisioning" || vm.sandboxId || this.locks.has(vm.id)) continue;
      this.store.deleteVm(vm.id);
      console.log(`[reconcile ${provider}] dropped VM ${vm.id}, whose create never finished`);
      this.emit("changed");
    }
  }

  /** Records a failure in the dashboard log, which keeps it across restarts and flags its VM or provider. */
  private failed(operation: string, error: unknown, subject: { vmId?: string; provider?: ProviderId }) {
    this.traffic.record({ kind: "provider", operation, ...subject, status: "error", reason: message(error) });
  }

  /** Reconnects VMs that were awake when VM Bridge stopped, and cleans up after anything a stop cut short. */
  async resume() {
    // Providers removed since still hold their VMs.
    const used = new Set([...this.settings.get("providers"), ...this.store.vms().map((vm) => vm.provider)]);
    // So the dashboard can tell sleeping VMs behind on sign-ins or variables before any VM wakes.
    for (const provider of used) void this.credentials(provider).catch(() => {});
    // Builds first, so `reap` leaves their VMs alone.
    this.prepareBases();
    void this.bases.reap().catch(() => {});
    for (const vm of this.store.vms()) this.retireUnfinished(vm.id, vm.provider);
    for (const provider of used) {
      void this.reconcile(provider);
      void this.bases.sweep(provider).catch(() => {});
    }
    for (const vm of this.store.vms()) {
      // A VM that failed while awake may still run. Connected, the idle sweep can put it to sleep.
      const awake = ["ready", "busy", "starting"].includes(vm.state) || (vm.state === "error" && mayBeAwake(vm));
      if (awake) void this.ensure(vm.id).catch(() => {});
      else if (vm.state === "sleeping" && mayBeAwake(vm)) void this.resumeCutShort(vm).catch(() => {});
    }
  }

  /**
   * A stop of VM Bridge cut this VM's sleep short. It reconnects unless the provider says it sleeps, so that the idle
   * sweep can put it to sleep: left running, it is billed, and ComputeSDK would delete it with its files.
   */
  private async resumeCutShort({ id, provider, sandboxId, lastConnectedAt }: VmRow) {
    const states = await this.driver(provider).states(this.labels()).catch(() => undefined);
    const state = states?.get(sandboxId!);
    const vm = this.store.vm(id);
    // Woken or deleted meanwhile, or woken and put back to sleep, which the answer is too old to tell anything about.
    if (this.closed || vm?.state !== "sleeping" || vm.sandboxId !== sandboxId || vm.lastConnectedAt !== lastConnectedAt || !mayBeAwake(vm)) return;
    if (state === "paused" || state === "stopped") this.store.updateVm(id, { lastSleptAt: Date.now() });
    else await this.ensure(id);
  }

  /** What VM Bridge gives a VM on `provider`. Kubi VMs also get the agents' screen tools, and Kubi's key for agents when set. */
  private async credentials(provider: ProviderId): Promise<VmCredentials> {
    const token = this.secrets.get("github.token");
    const account = this.settings.get("github");
    const github = token && account ? { token, login: account.login, name: account.name ?? account.login, email: account.email } : undefined;
    const env = envVars(this.secrets);
    const kubiKey = provider === "kubi" ? providerValues(this.settings, this.secrets, provider).agentKey : undefined;
    const credentials: VmCredentials = {
      ...(await this.agents.vmSecrets()),
      github,
      ...(Object.keys(env).length ? { env } : {}),
      ...(provider === "kubi" ? { screen: kubiKey ? { kubiKey } : {} } : {}),
    };
    const fingerprint = credentialsFingerprint(credentials, this.store.encryption);
    if (fingerprint !== this.latest.get(provider)) {
      this.latest.set(provider, fingerprint);
      this.emit("changed");
    }
    return credentials;
  }

  /**
   * Refreshes the Codex sign-in when it is due and gives the new tokens to every awake VM, before
   * Codex there refreshes on its own and retires the refresh token the other VMs hold.
   */
  async syncCodexAuth() {
    if (!this.agents.codexDue()) return;
    const boxes = [...this.boxes];
    let adopted = false;
    for (const [vmId, box] of boxes) {
      const current = await readCodexAuth(box);
      if (current && (await this.agents.adoptCodex(current, vmId))) adopted = true;
    }
    // The VM's own refresh retired the refresh token the other VMs hold, so they all need the adopted file.
    const authJson = await this.agents.refreshCodex(!adopted);
    if (!authJson) return;
    await Promise.all(boxes.map(([, box]) => writeCodexAuth(box, authJson).catch(() => {})));
  }

  close() {
    this.closed = true;
    for (const backend of this.backends.values()) backend.close();
    this.backends.clear();
  }
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
