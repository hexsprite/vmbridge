import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { SandboxError, type Preview } from "@opencoredev/sandbox-sdk";
import { hostPattern, type ProviderId, type ProviderSetup, type RepoSetup, type SeparateRepo, type VmSize, type VmState } from "@vmbridge/contracts";
import { hasScreen, hasSize, providers, sizeOf, type Box, type Driver } from "./providers/index.ts";
import { isNoCapacity, isTakenBack, type CreateVm, type SignIn } from "./providers/types.ts";
import { BudgetReached } from "./budget.ts";
import { envVars, repoEnvVars, type Settings, type Secrets } from "./settings.ts";
import { busyNotice, choose, type Choice, maxThreadVms, maxVmsPerProject, mayHold, overflowRetryMs, ownVm, roomiest, ruleFor, type VmLoad } from "./placement.ts";
import type { OwnVm, ProjectRow, Store, VmRow } from "./store.ts";
import { sleep, type OpenSocket } from "./runtime.ts";
import type { Traffic } from "./traffic.ts";
import { Backend, TokenRejected } from "./vm/backend.ts";
import { onlyAgent, type AgentAuth } from "./agent-auth/profiles.ts";
import { githubName } from "./gateway/repos.ts";
import { hasLiveWork, type Shell } from "./gateway/types.ts";
import type { Skills } from "./skills.ts";
import { Bases } from "./vm/bases.ts";
import { initFileName, runInitScript, snapshotOwner, type InitScript } from "./vm/init-script.ts";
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
import { takeCheckout } from "./vm/saved-checkout.ts";
import { syncSkills } from "./vm/skills.ts";
import { checkoutRoot, clonedPath, cloneProgram, credentialsFingerprint, prepareVm, quote, readCodexAuth, root, runProgram, resolveT3Version, startT3, t3Port, writeCodexAuth, writeCredentials, type VmCredentials } from "./vm/runtime.ts";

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
/** Provider keys of base snapshot build VMs (see vm/bases.ts), with the same suffix. */
const buildKey = /^base-[0-9a-f]{12}(?:-[0-9a-z]+)?$/;
/** A repository's vb-init.sh read this recently is not read again. */
const initFileFreshMs = 60_000;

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

const repoName = (url: string) =>
  new URL(url).pathname.split("/").filter(Boolean).pop()?.replace(/\.git$/, "") || "repository";

/** A placement choice, and whether the thread was to get a VM of its own. */
const chosen = (choice: Choice | null, thread: boolean) => choice && { ...choice, thread };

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
  /** Fingerprint of the sign-ins and variables VM Bridge last gave out to each kind of VM (see `credentialsKind`), once it has. */
  private readonly latest = new Map<string, string>();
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
  /** VMs whose machine the provider took back, or is about to, recorded once each until the VM connects again. */
  private readonly reclaimed = new Set<string>();
  /**
   * VMs a project with a setup script is being set up on, by VM ID. It can show on the VM only once its script ran and it
   * is cloned, and no other repository may join before that.
   */
  private readonly reserved = new Map<string, string>();
  /** The setup scripts that failed on a VM, by repository, until one works, the script changes or the VM goes. */
  private readonly initFailures = new Map<string, { vmId: string; projectId: string; script: string; reason: string }>();
  /** When each repository's script was started again after it failed on a VM, while it runs. */
  private readonly initRetries = new Map<string, number>();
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

  /** Why new VMs and wakes are refused now, such as a spent budget (see `Budget.refusal`). Null: they are not. */
  refusal: () => string | null = () => null;

  /**
   * Reads a GitHub repository's vb-init.sh from its default branch, null when it has none. With `hadOne`, it makes sure
   * the file is gone rather than the repository hidden from the token. The bridge sets it.
   */
  readInitFile?: (repo: string, hadOne: boolean) => Promise<string | null>;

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
      () => this.secrets.get("github.token"),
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

  /**
   * Creates a VM, on the default provider and size unless told otherwise. It is not started or connected yet. `url` is the
   * repository it is for, which it is kept to when its rule says so, or when it is made for one `thread` of it.
   */
  async create(
    choice: { provider?: ProviderId; size?: VmSize; discardOnError?: boolean; signal?: AbortSignal; init?: InitScript; url?: string; thread?: boolean } = {},
  ): Promise<VmRow> {
    choice.signal?.throwIfAborted();
    this.refuse();
    const provider = choice.provider ?? this.available();
    if (!this.settings.get("providers").includes(provider)) throw new Error(`Add ${providers[provider].label} in Accounts first.`);
    if (this.settingUp(provider)) throw new SettingUp(provider);
    const size = choice.size ?? this.defaultSize(provider);
    if (!hasSize(provider, size)) throw new Error(`${providers[provider].label} has no ${size} size.`);
    const repo = choice.thread && choice.url ? githubName(choice.url)?.toLowerCase() : undefined;
    const kept = ownVm(this.settings.get("repoRules"), choice.url);
    const own: OwnVm | null = repo ? { repo, ...kept, thread: true } : kept;
    if (own?.separate && providers[provider].existingMachines) {
      throw new Error(`${own.repo} is kept separate, and ${providers[provider].label} machines can hold files of other repositories. Pick another provider for it.`);
    }
    if (own?.internet) {
      if (!providers[provider].features.limitsInternet) {
        throw new Error(`${own.repo} has limited internet access, which ${providers[provider].label} cannot do. Pick another provider for it.`);
      }
      // Claude's own service may be the user's, at any address.
      const claude = URL.parse((await this.agents.vmSecrets()).anthropicBaseUrl ?? "")?.hostname;
      if (claude && hostPattern.test(claude)) own.internet.hosts = [...new Set([...own.internet.hosts, claude])];
    }
    const driver = this.driver(provider);
    const id = shortId();
    this.store.insertVm({ id, provider, name: `vm-${id.slice(0, 6)}`, size, state: "provisioning", createdAt: Date.now(), own });
    this.emit("changed");
    // Under the VM's lock, so deleting a VM that is still being created waits and then deletes it at the provider too.
    return this.exclusive(id, async () => {
      const started = performance.now();
      const watch = stopwatch("create", id);
      let box: Box;
      let based: boolean;
      try {
        ({ box, based } = await this.createBox(provider, driver, { key: id, size: sizeOf(provider, size), labels: this.labels(), ports: vmPorts, hosts: own?.internet?.hosts, signal: choice.signal }, choice.init));
        watch.lap(based ? "provider create from base snapshot" : "provider create");
      } catch (error) {
        this.traffic.record({ kind: "provider", operation: "create VM", vmId: id, status: "error" });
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
   * building a new snapshot when one is due. With `init`, the repository's own snapshot comes first.
   */
  private async createBox(provider: ProviderId, driver: Driver, input: CreateVm, init?: InitScript): Promise<{ box: Box; based: boolean }> {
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
    let created: { box: Box; based: boolean } | undefined;
    /** Snapshots to build, the plain one first: a repository's starts from it. */
    const due: (InitScript | undefined)[] = [];
    for (const own of init ? [init, undefined] : [undefined]) {
      if (created && !due.length) break;
      const choice = this.bases.choose(provider, input.size.id, version, own);
      let rebuild = choice.rebuild;
      if (choice.from && !created) {
        try {
          created = { box: await driver.create(input, choice.from), based: true };
        } catch (error) {
          signal?.throwIfAborted();
          this.traffic.record({ kind: "provider", operation: `create VM from base snapshot: ${message(error)}`, vmId: input.key, status: "error" });
          // A full plan would refuse a plain create too. Only a snapshot the provider no longer has is replaced: other
          // errors leave a working one alone and fall back to a plain create.
          if (error instanceof SandboxError && error.code === "quota") throw error;
          if (error instanceof SandboxError && error.code === "not_found") {
            this.bases.failed(provider, input.size.id, choice.from, own && snapshotOwner(own));
            rebuild = true;
          }
        }
      }
      if (rebuild) due.unshift(own);
    }
    if (!created) {
      signal?.throwIfAborted();
      created = { box: await driver.create(input), based: false };
    }
    if (!signal?.aborted) for (const own of due) this.bases.rebuild(provider, input.size.id, version, false, own);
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

  /**
   * A repository's setup script: the one saved in the dashboard, else its vb-init.sh as last read. Null when it has
   * neither, or is not on GitHub.
   */
  initScript(url: string): (InitScript & { source: RepoSetup["source"] }) | null {
    const name = githubName(url);
    if (!name) return null;
    const repo = name.toLowerCase();
    const rule = this.ruleFor(url);
    const tokenless = rule?.separate?.github === false;
    const hosts = ownVm(this.settings.get("repoRules"), url)?.internet?.hosts;
    if (rule?.setupScript) return { repo, name, script: rule.setupScript, source: "dashboard", tokenless, hosts };
    const file = this.store.initFile(repo)?.script;
    return file ? { repo, name, script: file, source: "file", tokenless, hosts } : null;
  }

  /** Reads a repository's vb-init.sh again, unless a script saved in the dashboard replaces it. A failed read keeps the last one. */
  private async refreshInitFile(url: string) {
    const repo = githubName(url)?.toLowerCase();
    if (!repo || !this.readInitFile || this.ruleFor(url)?.setupScript) return;
    const known = this.store.initFile(repo);
    if (known && Date.now() - known.checkedAt < initFileFreshMs) return;
    try {
      const text = await this.readInitFile(repo, Boolean(known?.script));
      const script = text?.trim() ? text.replaceAll("\r\n", "\n") : null;
      this.store.saveInitFile(repo, script, Date.now());
      if (script !== (known?.script ?? null)) this.emit("changed");
    } catch (error) {
      this.traffic.record({ kind: "system", operation: `read ${initFileName} of ${repo}`, status: "error", reason: message(error) });
    }
  }

  /**
   * On start, hourly, and when repository settings change: reads each repository's vb-init.sh again and builds the
   * snapshot of each whose script it does not hold. One only behind on T3 or a week old waits for the repository's next
   * new VM, so repositories nobody uses cost nothing. Deletes the snapshots no new VM would start from anymore.
   */
  async prepareRepos() {
    await Promise.all(this.store.projects().map((project) => this.refreshInitFile(project.url)));
    const id = (provider: ProviderId, size: VmSize, repo: string) => `${provider}:${size}:${repo}`;
    const wanted = new Set<string>();
    for (const { url, init } of this.scripted()) {
      const usual = this.usualPlacement(url);
      if (!usual) continue;
      wanted.add(id(usual.provider, usual.size, snapshotOwner(init)));
      if (this.bases.lacks(usual.provider, usual.size, init)) this.bases.rebuild(usual.provider, usual.size, this.t3Version(), false, init);
    }
    for (const { provider, size, repo } of this.store.repoBases()) {
      if (!wanted.has(id(provider, size, repo))) void this.bases.dropRepo(provider, size, repo).catch(() => {});
    }
  }

  /** Every repository with a setup script: those opened, and those with one saved in the dashboard before that. */
  private scripted() {
    const opened = this.store.projects().map((project) => project.url);
    const known = new Set(opened.map((url) => githubName(url)?.toLowerCase()));
    const rules = this.settings
      .get("repoRules")
      .filter((rule) => rule.setupScript && !known.has(rule.repo.toLowerCase()))
      .map((rule) => `https://github.com/${rule.repo}`);
    return [...opened, ...rules].flatMap((url) => {
      const init = this.initScript(url);
      return init ? [{ url, init }] : [];
    });
  }

  /**
   * Tries a repository's script again after it failed: builds its snapshot or, where the provider has none, runs it on
   * the VM it failed on.
   */
  retryRepo(repo: string) {
    const url = `https://github.com/${repo}`;
    const init = this.initScript(url);
    const usual = this.usualPlacement(url);
    if (!init || !usual) return;
    if (this.bases.supported(usual.provider)) return this.bases.rebuild(usual.provider, usual.size, this.t3Version(), true, init);
    const failure = this.initFailures.get(init.repo);
    if (!failure || this.initRetries.has(init.repo)) return;
    this.initRetries.set(init.repo, Date.now());
    this.emit("changed");
    void this.exclusive(`project:${failure.projectId}`, async () => {
      await this.ensure(failure.vmId);
      const release = this.lease(failure.vmId);
      await this.installTools(failure.vmId, this.project(failure.projectId), () => {}).finally(release);
    })
      // A VM that did not wake says so on its own card.
      .catch(() => {})
      .finally(() => {
        this.initRetries.delete(init.repo);
        this.emit("changed");
      });
  }

  /** How getting each repository's tools ready goes, for the dashboard. */
  repoSetups(): RepoSetup[] {
    return this.scripted().map(({ url, init }) => {
      const usual = this.usualPlacement(url);
      let snapshot: ProviderSetup = usual ? this.bases.status(usual.provider, usual.size, init) : { state: "none" };
      // Without a snapshot to build, how the script did on the repository's own VM is all there is to tell.
      if (snapshot.state === "unsupported") {
        const retrying = this.initRetries.get(init.repo);
        const failure = this.initFailures.get(init.repo);
        if (retrying) snapshot = { state: "building", startedAt: retrying };
        else if (failure?.script === init.script) snapshot = { state: "failed", reason: failure.reason };
      }
      return { repo: githubName(url)!, source: init.source, snapshot };
    });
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
    await this.prepareRepos();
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

  /**
   * Asks the provider whether a VM still reaches only `hosts`, before it gets any sign-in: a wake can restore it as
   * another sandbox. Throws when it reaches more, or the provider does not say, so the VM goes back to sleep.
   */
  private async checkInternet(provider: ProviderId, driver: Driver, sandboxId: string, hosts: string[]) {
    const reachable = await driver.reachableHosts?.(sandboxId);
    // Superserve's list has the name servers it needs too.
    if (!reachable?.every((host) => hosts.includes(host) || /^(1\.1\.1\.1|8\.8\.8\.8)(\/32)?$/.test(host))) {
      throw new Error(`${providers[provider].label} does not confirm this VM's limited internet access, so VM Bridge did not start it.`);
    }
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
      box = await driver.wake({
        key: vm.id,
        size: sizeOf(vm.provider, vm.size),
        labels: this.labels(),
        ports: vmPorts,
        hosts: vm.own?.internet?.hosts,
        sandboxId: vm.sandboxId,
        checkpoint: vm.checkpoint,
      });
      watch.lap("provider wake");
      if (vm.own?.internet) await this.checkInternet(vm.provider, driver, box.id, vm.own.internet.hosts);
      // Restoring a checkpoint makes a new sandbox. It holds the files now, so the checkpoint can go.
      if (box.id !== vm.sandboxId) {
        this.store.updateVm(vmId, { sandboxId: box.id, checkpoint: null });
        const { checkpoint } = vm;
        if (checkpoint) {
          await driver.deleteCheckpoint(checkpoint).catch((error) => {
            // On record, so the next sweep deletes it instead of it being billed forever.
            this.store.retireSnapshot(vm.provider, checkpoint);
            this.failed("delete snapshot", error, { vmId, provider: vm.provider });
          });
        }
      }
      signal?.throwIfAborted();
      this.boxes.set(vmId, box);
      this.saveMachine(vmId, driver, box.id);
      if (wasAsleep && !providers[vm.provider].features.keepsMemory) this.restarted.add(box);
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
      if (wasAsleep) this.store.recordVmEvent(vm, vm.lastConnectedAt === null ? "start" : "wake", durationMs);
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
    if (this.agents.codexDue() && this.getsCodex(vm)) {
      const codexAuth = await readCodexAuth(box);
      if (codexAuth) await this.agents.adoptCodex(codexAuth, vm.id);
      watch.lap("read Codex sign-in");
    }
    const credentials = await this.credentials(vm);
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
      const ours = (await this.credentials(vm)).codexAuthJson;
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
    const latest = this.latest.get(this.credentialsKind(vm));
    return Boolean((latest && vm.t3Credentials !== latest && this.unrestartable.get(vmId) !== latest) || this.t3Update(vm));
  }

  /** True when a VM, awake or asleep, has yet to start T3 with the current sign-ins and variables. */
  behind(vm: VmRow) {
    const latest = this.latest.get(this.credentialsKind(vm));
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
      const credentials = await this.credentials(vm);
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
      const vm = this.store.vm(vmId);
      const current = vm && this.getsCodex(vm) ? await readCodexAuth(box) : null;
      if (current) await this.agents.adoptCodex(current, vmId);
    }
    // One after another, as reading them can refresh the Codex sign-in. Sleeping VMs' too, to tell which are behind.
    const byKind = new Map<string, { credentials: VmCredentials; fingerprint: string }>();
    for (const vm of this.store.vms()) {
      const kind = this.credentialsKind(vm);
      if (vm.state === "gone" || byKind.has(kind)) continue;
      const credentials = await this.credentials(vm);
      byKind.set(kind, { credentials, fingerprint: credentialsFingerprint(credentials, this.store.encryption) });
    }
    await Promise.all(
      awake.map(({ vmId, box }) =>
        this.exclusive(vmId, async () => {
          const vm = this.store.vm(vmId);
          const given = vm && byKind.get(this.credentialsKind(vm));
          if (given && this.backend(vmId)) await writeCredentials(box, given.credentials, given.fingerprint);
        }).catch(() => this.traffic.record({ kind: "provider", operation: "write sign-ins", vmId, status: "error" })),
      ),
    );
  }

  /**
   * Brings a VM's skills and instructions up to date. A VM that never had any, and still should not, is left alone.
   * `manifest` is the VM's skills manifest when the caller read it already. Returns whether anything changed on the VM.
   */
  private async syncSkills(vmId: string, box: Box, manifest?: string | null) {
    const vm = this.store.vm(vmId);
    const state = this.skills.state(Boolean(vm && hasScreen(vm.provider)));
    if (!state.skills.length && !state.instructions.length && !vm?.skills) return false;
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
          if (!box || !vm || !this.backend(vmId) || vm.skills === this.skills.state(hasScreen(vm.provider)).fingerprint) return;
          await this.syncSkills(vmId, box);
        }).catch(() => {}),
      ),
    );
    this.emit("changed");
  }

  private async sleepBox(vmId: string, driver: Driver, box: Box) {
    this.boxes.delete(vmId);
    this.prepared.delete(vmId);
    const { checkpoint } = await driver.sleep(box);
    this.store.updateVm(vmId, { checkpoint: checkpoint ?? null, lastSleptAt: Date.now() });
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
   */
  sleep(vmId: string, idle?: (backend: Backend) => Promise<boolean>) {
    return this.exclusive(vmId, async () => {
      // Put to sleep, it no longer waits for a machine. The idle sweep leaves waiting VMs alone (see `waitingForMachine`).
      this.waiting.delete(vmId);
      this.reclaimed.delete(vmId);
      const vm = this.store.vm(vmId);
      const backend = this.backends.get(vmId);
      // A checkpoint means the sandbox is already gone, such as after a failed wake put the VM back to sleep.
      if (!vm?.sandboxId || vm.checkpoint || vm.state === "sleeping" || vm.state === "gone") return;
      const started = performance.now();
      const driver = this.driver(vm.provider);
      const box = this.boxes.get(vmId) ?? (await driver.connect(vm.sandboxId));
      if (idle && backend?.open && !(await idle(backend))) return;
      // Nothing may wait between this check and taking the backend away, or new work could start on a closing socket.
      if (idle && this.leased(vmId)) return;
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
      } catch (error) {
        this.setState(vmId, "error", message(error));
        this.failed("sleep VM", error, { vmId, provider: vm.provider });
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

  /**
   * Deletes the VM at the provider. Its projects keep their other VMs, or get a new one next time. With `ready`, only when
   * that says so, asked with the VM still connected, and no request holds the VM. Returns whether it went ahead.
   */
  destroy(vmId: string, ready?: (backend: Backend, box: Box) => Promise<boolean>) {
    return this.exclusive(vmId, async () => {
      const vm = this.store.vm(vmId);
      if (!vm) return true;
      if (ready) {
        const backend = this.backend(vmId);
        const box = this.boxes.get(vmId);
        if (!backend || !box || !(await ready(backend, box))) return false;
        // Nothing may wait between this check and taking the backend away, or new work could start on the VM.
        if (this.leased(vmId) || this.backend(vmId) !== backend) return false;
      }
      this.backends.get(vmId)?.close();
      this.backends.delete(vmId);
      this.boxes.delete(vmId);
      this.prepared.delete(vmId);
      this.waiting.delete(vmId);
      this.reclaimed.delete(vmId);
      for (const [repo, failure] of this.initFailures) if (failure.vmId === vmId) this.initFailures.delete(repo);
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
      return true;
    });
  }

  private ruleFor(url: string) {
    return ruleFor(this.settings.get("repoRules"), url);
  }

  private mayHold(url: string, vm: VmRow) {
    return mayHold(this.settings.get("repoRules"), url, vm.own);
  }

  /**
   * The VM a project's root folder and new automations go to: its first one, or once its rule keeps it separate, the first
   * made for it since. Never one made for a single thread. Undefined until it has one.
   */
  home(project: ProjectRow) {
    return project.vms.find(({ vmId }) => {
      const vm = this.store.vm(vmId);
      return vm && !vm.own?.thread && this.mayHold(project.url, vm);
    });
  }

  /** `placement` while every provider is ready. Null before one is added. */
  private usualPlacement(url: string): { provider: ProviderId; size: VmSize } | null {
    const rule = this.ruleFor(url);
    const provider = rule?.provider && this.settings.get("providers").includes(rule.provider) ? rule.provider : this.settings.get("defaultProvider");
    return provider && { provider, size: rule?.size && hasSize(provider, rule.size) ? rule.size : this.defaultSize(provider) };
  }

  /** Provider and size for a new VM holding this repository: its rule, else the defaults. */
  placement(url: string): { provider: ProviderId; size: VmSize } {
    const rule = this.ruleFor(url);
    // A rule naming a provider that was removed since falls back to the default.
    // So does one naming a provider still setting up.
    const ruled = rule?.provider && this.settings.get("providers").includes(rule.provider) && !this.settingUp(rule.provider) ? rule.provider : null;
    const provider = ruled ?? this.available();
    // A rule's size is for its provider, or the default provider when it names none, which can change since.
    const size = rule?.size && hasSize(provider, rule.size) ? rule.size : this.defaultSize(provider);
    return { provider, size };
  }

  /** A VM to read T3's configuration from when none is cached: any existing VM, or a new one. Concurrent callers share one. */
  any(): Promise<string> {
    const added = this.settings.get("providers");
    const vms = this.store.vms().filter((vm) => added.includes(vm.provider) && vm.state !== "gone" && vm.sandboxId && !vm.own);
    const awake = vms.find((vm) => this.backend(vm.id));
    if (awake) return Promise.resolve(awake.id);
    this.bootstrapping ??= (async () => {
      const vmId = vms[0]?.id ?? (await this.create()).id;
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
   * room, waking it if it sleeps, else another VM of the provider and size new ones get (one with room, or a new one; see
   * `addVm`), else the least loaded one with a notice.
   * With a rule for a VM per thread, it is always a new one, until none can be added. OpenCode, which never says when its
   * work is done, shares VMs all the same.
   * Threads already running never move. `placed` runs before the next placement for this project starts,
   * so it can count the thread toward that VM's load before T3 reports it.
   */
  placeThread(
    projectId: string,
    options: PlacementOptions & {
      /** Only these VMs, as when the thread starts from a branch only they have, unless none of them can take it. */
      only?: ReadonlySet<string>;
      placed: (vmId: string) => void;
      progress: (detail: string) => void;
    },
  ): Promise<ThreadPlacement> {
    const { only, placed, progress, forOpenCode, signal } = options;
    return this.exclusive(`project:${projectId}`, async () => {
      const primary = await this.placePrimary(projectId, progress, options);
      // VMs that failed to wake or set up during this placement.
      const failed = new Set<string>();
      for (;;) {
        signal?.throwIfAborted();
        const project = this.project(projectId);
        const choice = this.threadChoice(project, failed, only, forOpenCode);
        if (!choice) throw new Error("None of this project's VMs could start, and VM Bridge could not add one.");
        if (choice.kind === "create") {
          let vmId: string | undefined;
          try {
            vmId = await this.addVm(project, progress, { ...this.placement(project.url), thread: choice.thread, discardOnError: true }, signal);
            await this.setUp(vmId, projectId, progress, options).finally(() => this.reserved.delete(vmId!));
            signal?.throwIfAborted();
            this.overflowFailedAt.delete(projectId);
            placed(vmId);
            return { vmId, notice: null };
          } catch (error) {
            signal?.throwIfAborted();
            this.overflowFailedAt.set(projectId, Date.now());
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
        const shared = choice.thread ? "VM Bridge could not add a VM for this thread, so it shares one." : null;
        return { vmId, notice: choice.room ? shared : busyNotice(choice.load) };
      }
    });
  }

  /**
   * Where `placeThread` puts a new thread now: one of the project's VMs (`failed` left out), or a new one. VMs of another
   * provider or size than the repository's rule names now get no new threads, unless no VM like that can be added. Those
   * the repository may not go on now, as once it is kept separate, never do.
   */
  private threadChoice(project: ProjectRow, failed: ReadonlySet<string>, only?: ReadonlySet<string>, forOpenCode = false): (Choice & { thread: boolean }) | null {
    const all = project.vms.flatMap(({ vmId }) => {
      const vm = this.store.vm(vmId);
      return vm && vm.state !== "gone" && this.mayHold(project.url, vm) ? [vm] : [];
    });
    const usable = (vms: VmRow[]) => vms.filter((vm) => !failed.has(vm.id));
    const holders = only ? usable(all).filter((vm) => only.has(vm.id)) : [];
    // A new VM would not have the branch either.
    if (holders.length) return chosen(choose(holders.map(this.load), false), false);
    if (only && project.vms.some(({ vmId }) => only.has(vmId)) && !all.some((vm) => only.has(vm.id))) {
      throw new Error("This branch is only on a VM this repository no longer uses for new threads. Push it there first.");
    }
    const target = this.newVmTarget(project.url);
    const retryAt = (this.overflowFailedAt.get(project.id) ?? -Infinity) + overflowRetryMs;
    const mayAdd = target !== null && Date.now() >= retryAt && !this.full(target.provider);
    // The user's own machines are not made new for anything.
    const thread = !forOpenCode && this.ruleFor(project.url)?.vmPerThread === true && !(target && providers[target.provider].existingMachines);
    const shared = all.filter((vm) => !vm.own?.thread);
    if (thread && mayAdd && all.length - shared.length < maxThreadVms) return { kind: "create", thread };
    const suited = target ? shared.filter((vm) => this.suits(project.url, vm, target)) : shared;
    const canCreate = !thread && mayAdd && suited.length < maxVmsPerProject;
    const candidates = usable(suited);
    return chosen(choose((candidates.length || canCreate ? candidates : usable(shared)).map(this.load), canCreate), thread);
  }

  /** `placement`, or null while no provider can take a new VM. */
  private newVmTarget(url: string) {
    try {
      return this.placement(url);
    } catch {
      return null;
    }
  }

  /**
   * Whether a VM has the provider and size the repository's rule names. What the rule leaves open, or `placement` could
   * not follow, such as a provider removed since, any VM has.
   */
  private suits(url: string, vm: VmRow, target: { provider: ProviderId; size: VmSize }) {
    const rule = this.ruleFor(url);
    if (rule?.provider === target.provider && vm.provider !== target.provider) return false;
    return rule?.size !== target.size || vm.size === target.size || providers[vm.provider].existingMachines === true;
  }

  /**
   * The VM a new thread of this project would go to now, for waking it early: the primary while it still needs the
   * project set up, else the one `placeThread` would choose. Null when placement would add a VM, or there is no project.
   */
  nextThreadVm(projectId: string): string | null {
    const project = this.store.project(projectId);
    const primary = project && this.home(project);
    if (!project || !primary) return null;
    if (!primary.checkoutPath) return primary.vmId;
    const choice = this.threadChoice(project, new Set());
    return choice?.kind === "use" ? choice.load.vmId : null;
  }

  private project(projectId: string): ProjectRow {
    const project = this.store.project(projectId);
    if (!project) throw new Error("Unknown project.");
    return project;
  }

  private async placePrimary(projectId: string, progress: (detail: string) => void, options: PlacementOptions): Promise<string> {
    const { signal } = options;
    signal?.throwIfAborted();
    const project = this.project(projectId);
    const primary = this.home(project);
    let vmId = primary?.vmId;
    if (primary?.checkoutPath) options.onCommit?.();
    else {
      vmId ??= await this.addVm(project, progress, this.placement(project.url), signal);
      await this.setUp(vmId, projectId, progress, options).finally(() => this.reserved.delete(vmId!));
    }
    // Its folder, terminals and new automations follow to the VM its rule keeps it on now.
    if (vmId && this.project(projectId).vms[0]?.vmId !== vmId) {
      this.store.setPrimaryVm(projectId, vmId);
      this.emit("changed");
    }
    return vmId!;
  }

  /**
   * Gives a project another VM: one of the provider and size it asks for that has room (see `roomiest`), whichever
   * repositories it already holds, else a new one. Repositories share VMs so a VM's memory and CPUs are not left idle.
   * One with a setup script keeps its VMs to itself (see `mayShare`), as two scripts may want different versions of a tool.
   * When no new VM can be made, such as when every AWS instance picked is in use, it shares one of them anyway. One that
   * needs VMs of its own (see `ownVm`) never shares: it fails instead. One for a single `thread` is always new.
   */
  private async addVm(
    project: ProjectRow,
    progress: (detail: string) => void,
    target: { provider: ProviderId; size: VmSize; thread?: boolean; discardOnError?: boolean },
    signal?: AbortSignal,
  ): Promise<string> {
    await this.refreshInitFile(project.url);
    signal?.throwIfAborted();
    const init = this.initScript(project.url) ?? undefined;
    const definition = providers[target.provider];
    const candidates = this.store
      .vms()
      .filter(
        (vm) =>
          !target.thread &&
          !vm.own?.thread &&
          vm.provider === target.provider &&
          // A VM on the user's own machine has no size to match: it is whatever the machine is.
          (definition.existingMachines || vm.size === target.size) &&
          vm.state !== "gone" &&
          vm.state !== "error" &&
          vm.sandboxId &&
          this.mayHold(project.url, vm) &&
          !project.vms.some((entry) => entry.vmId === vm.id),
      );
    const loads = candidates.map(this.load);
    let vmId = roomiest(candidates.filter((vm) => this.mayShare(project, vm.id)).map(this.load))?.vmId;
    // Every machine picked is in use: share the least busy VM rather than ask for one that cannot start.
    const busy = choose(loads, false);
    if (!vmId && busy?.kind === "use" && this.full(target.provider)) vmId = busy.load.vmId;
    if (!vmId) {
      progress(definition.existingMachines ? `Starting one of your ${definition.label} instances` : `Creating a VM on ${definition.label}`);
      try {
        // With a VM to fall back to, a failed create leaves no error card behind.
        vmId = (await this.create({ ...target, init, signal, url: project.url, discardOnError: target.discardOnError || loads.length > 0 })).id;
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
    // Until the caller has set it up. One shared for lack of room stays open to others.
    if (init && this.mayShare(project, vmId)) this.reserved.set(vmId, project.id);
    return vmId;
  }

  /** Whether a project may join a VM by choice: neither it nor a project there has a setup script, or the VM is empty. */
  private mayShare(project: ProjectRow, vmId: string) {
    const reservedFor = this.reserved.get(vmId);
    const others = this.store.projects().filter((other) => other.id !== project.id && (other.id === reservedFor || other.vms.some((entry) => entry.vmId === vmId)));
    return !others.length || ![project, ...others].some((entry) => this.initScript(entry.url));
  }

  async prepareLinkedProject(vmId: string, projectId: string) {
    await this.exclusive(`project:${projectId}`, async () => {
      const vm = this.store.vm(vmId);
      if (!vm || !this.mayHold(this.project(projectId).url, vm)) throw new Error("This repository may not go on that VM.");
      if (!this.project(projectId).vms.some((entry) => entry.vmId === vmId)) this.store.addProjectVm(projectId, vmId);
      await this.setUp(vmId, projectId, () => {});
    });
  }

  /**
   * Wakes one of a project's VMs and makes sure it holds the checkout and T3 knows the project. For OpenCode it waits
   * only until the VM is prepared, and T3 learns of a new checkout once it answers.
   */
  private async setUp(vmId: string, projectId: string, progress: (detail: string) => void, options: PlacementOptions = {}) {
    const { signal, detail, forOpenCode } = options;
    signal?.throwIfAborted();
    const project = this.project(projectId);
    let backend: Backend | undefined;
    if (forOpenCode) {
      if (!this.machineReady(vmId)) progress(this.wakeStep(vmId));
      await this.machine(vmId, detail);
    } else {
      const step = this.backend(vmId) ? undefined : this.wakeStep(vmId);
      // Register our interest before publishing progress, which can synchronously cancel this wake.
      const waking = this.ensureTelling(vmId, detail, signal);
      if (step) progress(step);
      backend = await waking;
      signal?.throwIfAborted();
    }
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
      await this.installTools(vmId, project, progress, signal);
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
   * Runs a repository's setup script on a VM it is about to be cloned on, unless the VM's snapshot already holds what it
   * installs. Before the clone, as in the snapshot, so the script does the same in both. A failure is reported and the
   * repository set up without the tools: its agents can still install what they need.
   */
  private async installTools(vmId: string, project: ProjectRow, progress: (detail: string) => void, signal?: AbortSignal) {
    const box = this.boxes.get(vmId);
    // Again here for a VM that was picked before, as when setting it up failed. Placement read it just now otherwise.
    await this.refreshInitFile(project.url);
    const init = this.initScript(project.url);
    if (!box || !init) return;
    try {
      await runInitScript(box, init, () => progress("Running the setup script"), signal);
      this.initFailures.delete(init.repo);
    } catch (error) {
      signal?.throwIfAborted();
      const reason = message(error).split("\n")[0]!;
      this.initFailures.set(init.repo, { vmId, projectId: project.id, script: init.script, reason });
      this.emit("changed");
      this.traffic.record({ kind: "system", operation: `run the setup script of ${init.repo}`, vmId, status: "error", reason });
      this.emit("notice", { tag: `init:${project.id}`, title: `Setting up ${project.title} did not finish`, body: reason });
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

  /** Clones the project into `path` (see `cloneProgram`), or brings the checkout its snapshot came with up to date. */
  private async clone(vmId: string, project: ProjectRow, path: string, signal?: AbortSignal) {
    const box = this.boxes.get(vmId);
    if (!box) throw new Error(`VM ${vmId} is not connected.`);
    const staging = `${root}/clone-${crypto.randomUUID()}`;
    const saved = takeCheckout(githubName(project.url)?.toLowerCase() ?? "", project.url, path, project.branch);
    const command = `set -eu\n. ${root}/env\n${saved}\n${cloneProgram(project.url, path, project.branch, staging)}\n: > ${clonedPath}`;
    try {
      const result = await box.run(command, { timeoutMs: 10 * 60_000, signal });
      signal?.throwIfAborted();
      if (result.ok) return;
      const output = result.stderr.slice(-400);
      if (/not found|could not read|authentication|403|404/i.test(output)) {
        const vm = this.store.vm(vmId);
        if (vm && this.limits(vm)?.github === false) throw new Error("This repository is kept separate, without the GitHub token. If it is private, allow the token for it in Settings.");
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

  private async findUntracked(provider: ProviderId) {
    const driver = this.driver(provider);
    const labels = this.labels();
    const listed = await driver.list(labels);
    for (const sandbox of listed) {
      // Checked here too, so a provider that ignored the filter cannot hand over another bridge's or anyone's machines.
      if (sandbox.labels.vmbridge !== labels.vmbridge || !sandbox.key) continue;
      const owner = vmKey.exec(sandbox.key)?.[1];
      if (!owner && !buildKey.test(sandbox.key)) continue;
      // Read now, not before listing, so a create or wake that finished meanwhile counts.
      if (this.store.vms().some((vm) => vm.sandboxId === sandbox.id)) continue;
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
    for (const vm of new Map(this.store.vms().map((vm) => [this.credentialsKind(vm), vm])).values()) void this.credentials(vm).catch(() => {});
    // Builds first, so `reap` leaves their VMs alone.
    this.prepareBases();
    void this.prepareRepos().catch(() => {});
    void this.bases.reap().catch(() => {});
    for (const provider of used) {
      void this.reconcile(provider);
      void this.bases.sweep(provider).catch(() => {});
    }
    for (const vm of this.store.vms()) {
      // A VM that failed while awake may still run. Connected, the idle sweep can put it to sleep.
      const awake = ["ready", "busy", "starting"].includes(vm.state) || (vm.state === "error" && mayBeAwake(vm));
      if (awake) void this.ensure(vm.id).catch(() => {});
    }
  }

  /** The sign-ins a VM is limited to, when it is of a repository kept separate: its rule's, or once it has none, those it was made with. */
  private limits({ own }: Pick<VmRow, "own">): SeparateRepo | undefined {
    return own?.separate && (this.ruleFor(own.repo)?.separate ?? own.separate);
  }

  private getsCodex(vm: Pick<VmRow, "own">) {
    const agent = this.limits(vm)?.agent ?? "codex";
    return agent === "codex";
  }

  /** VMs of one kind get the same sign-ins and variables. */
  private credentialsKind(vm: Pick<VmRow, "provider" | "own">) {
    return JSON.stringify([vm.provider, vm.own?.repo ?? null, this.limits(vm) ?? null]);
  }

  /** What VM Bridge gives a VM. Kubi VMs also get the agents' screen tools, and Kubi's key for agents when set. */
  private async credentials(vm: Pick<VmRow, "provider" | "own">): Promise<VmCredentials> {
    const { provider } = vm;
    const limits = this.limits(vm);
    const token = this.secrets.get("github.token");
    const account = this.settings.get("github");
    const github = token && account && limits?.github !== false ? { token, login: account.login, name: account.name ?? account.login, email: account.email } : undefined;
    const env = { ...(limits ? {} : envVars(this.secrets)), ...(vm.own ? repoEnvVars(this.secrets, vm.own.repo) : {}) };
    const kubiKey = provider === "kubi" && !limits ? providerValues(this.settings, this.secrets, provider).agentKey : undefined;
    const signIns = await this.agents.vmSecrets();
    const credentials: VmCredentials = {
      ...(limits?.agent ? onlyAgent(signIns, limits.agent) : signIns),
      github,
      ...(Object.keys(env).length ? { env } : {}),
      ...(provider === "kubi" ? { screen: kubiKey ? { kubiKey } : {} } : {}),
    };
    const fingerprint = credentialsFingerprint(credentials, this.store.encryption);
    const kind = this.credentialsKind(vm);
    if (fingerprint !== this.latest.get(kind)) {
      this.latest.set(kind, fingerprint);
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
    const boxes = [...this.boxes].filter(([vmId]) => {
      const vm = this.store.vm(vmId);
      return vm && this.getsCodex(vm);
    });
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
