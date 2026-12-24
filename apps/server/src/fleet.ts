import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { SandboxError, type Preview } from "@opencoredev/sandbox-sdk";
import {
  hostPattern,
  type LaunchKind,
  type ProviderId,
  type ProviderSetup,
  type RepoSetup,
  type SeparateRepo,
  type StartPart,
  type StartStep,
  type Usage,
  type VmFolder,
  type VmProgress,
  type VmShape,
  type VmSize,
  type VmStart,
  type VmState,
} from "@vmbridge/contracts";
import { defaultIdleMinutes, hasSize, providers, sizeOf, type Box, type Driver } from "./providers/index.ts";
import { failureText, isNoCapacity, isTakenBack, type CreateVm, type SignIn } from "./providers/types.ts";
import { median } from "./analytics.ts";
import { buildSeconds } from "./benchmarks.ts";
import { BudgetReached } from "./budget.ts";
import { envVars, repoEnvVars, type Settings, type Secrets } from "./settings.ts";
import { fit, machineRequest, mixReason, mostGb, projectNeed, rank, type Offer } from "./picker.ts";
import { hourlyUsd, isFree } from "./pricing.ts";
import { busyNotice, choose, maxThreadVms, maxVmsPerProject, mayHold, minDiskFree, overflowRetryMs, ownVm, roomiest, ruleFor, type Choice, type VmLoad } from "./placement.ts";
import { primaryVm, type MoveRow, type OwnVm, type ProjectRow, type Store, type VmRow } from "./store.ts";
import { isNewer } from "./release.ts";
import { sleep, type OpenSocket } from "./runtime.ts";
import { shortReason, type Traffic } from "./traffic.ts";
import { Backend, previewAnswers, previewTarget, TokenRejected } from "./vm/backend.ts";
import { onlyAgent, type AgentAuth } from "./agent-auth/profiles.ts";
import { githubOwners, githubTokenFor } from "./github.ts";
import { githubName } from "./gateway/repos.ts";
import { hasLiveWork, type Shell } from "./gateway/types.ts";
import type { Skills } from "./skills.ts";
import { Bases } from "./vm/bases.ts";
import { deleteFolder, DiskFull, isDiskFull, largestFolders } from "./vm/disk.ts";
import { initFileName, runInitScript, snapshotOwner, type InitScript } from "./vm/init-script.ts";
import { newToken } from "./auth/tokens.ts";
import { GitHubApps, type OwnerToken } from "./github-app.ts";
import { givenBy } from "./given.ts";
import {
  findWorktreeProgram,
  listWorktreesProgram,
  makeWorktreeProgram,
  openCodeBusy,
  openCodeSchedule,
  OpenCodeServer,
  opencodePort,
  devRelayHeaders,
  devRelayPort,
  devRelayProgram,
  readWorktreeState,
  removeWorktreeProgram,
  unsavedWorktreesProgram,
  startOpenCode,
  stopOpenCode,
  worktreeName,
  worktreePath,
  worktreeStateProgram,
  type WorktreeState,
} from "./vm/opencode.ts";
import { readOpenCodeSessions } from "./vm/opencode-sessions.ts";
import { codexBusy, codexFolders, codexPort, startCodex, stopCodex } from "./vm/codex.ts";
import { outdatedNote, takeCheckout } from "./vm/saved-checkout.ts";
import { syncSkills } from "./vm/skills.ts";
import { readT3Log } from "./vm/t3-log.ts";
import { forgetProgram, programSessions, programsBusy, terminalPrograms, type ProgramSession, type SessionState } from "./vm/terminal-programs.ts";
import { checkoutRoot, clearCaches, clonedPath, cloneProgram, credentialsFingerprint, fetchRefProgram, fetchRestProgram, partialClone, prepareVm, quote, readCodexAuth, resolveT3Version, root, runProgram, startT3, t3Port, writeCodexAuth, writeCredentials, writeGitHubTokens, type VmCredentials } from "./vm/runtime.ts";

type FleetEvents = {
  /** The VM can serve OpenCode, even if T3 has not connected yet. */
  prepared: [vmId: string];
  /** A VM's T3 server is connected and subscribed. */
  awake: [vmId: string];
  /** A VM went to sleep, disconnected, or was removed. */
  offline: [vmId: string];
  /** The user does not trust a VM. What is open to it past its T3 has to end too. */
  distrusted: [vmId: string];
  /** VM Bridge started waking a VM (`fromSleep`), or connecting again to one that kept running. `awake` or `wakeFailed` follows. */
  waking: [vmId: string, fromSleep: boolean];
  /** What a create, wake or reconnect is doing now, in a few plain words (see `step`). */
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

export class FolderNotListed extends Error {}
/** The user does not trust the VM (see `Fleet.distrust`), so nothing may wake it or be sent to it. */
export class NotTrusted extends Error {
  constructor(name: string) {
    super(`${name} is marked as not trusted, so VM Bridge does not use it. New work goes to another VM.`);
  }
}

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

/** What a VM is called until AWS or the user names it. */
const autoName = (id: string) => `vm-${id.slice(0, 6)}`;

const shortId = () =>crypto.randomUUID().replaceAll("-", "").slice(0, 12);

/** How often `Fleet.watchRunning` asks the providers which VMs run. */
export const watchRunningMs = 5 * 60_000;

/** How often to look for untracked VMs before a create, after the check on start. */
export const reconcileEveryMs = 10 * 60_000;

/**
 * What VM Bridge reaches on each VM. Railway opens only the ports a VM was made or last woken with, so a Railway VM
 * awake from before a port was added reaches it once it sleeps and wakes. Other providers open any port on demand.
 */
export const vmPorts = [t3Port, opencodePort, devRelayPort];
/** How long after a failed delete `Fleet.deleteExpired` tries again. */
const deleteAgainMs = 10 * 60_000;
/** How often the sidebar's look at a worktree fetches its base branch, to say how far behind it is. */
const baseFetchMs = 10 * 60_000;
/** Provider keys VM Bridge creates: a VM's ID, with a suffix when it starts from a snapshot or checkpoint. */
const vmKey = /^([0-9a-f]{12})(?:-[0-9a-z]+)?$/;
/** How long after a failed create its provider is asked for a VM it made all the same. */
const failedCreateMs = 10 * 60_000;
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

/** Every text in a JSON value. */
const strings = (value: unknown): string[] =>
  typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];

/** Whether OpenCode, `vb codex` or an agent in a terminal, such as `vb claude`, may be working on the VM. T3 says itself whether its own agents are. */
async function agentBusy(box: Box, openCodeSchedule?: Parameters<typeof openCodeBusy>[1]) {
  const busy = await Promise.all([openCodeBusy(box, openCodeSchedule), codexBusy(box), programsBusy(box)]);
  return busy.includes(true);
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
  /** VM Bridge compared providers for it. */
  picked: boolean;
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

/**
 * Whether a create failed because the provider is down or full, which another provider may not be. A timeout and an
 * unknown outcome are how some providers' outages show. Others, such as a refused key, are for the user to fix.
 */
const downOrFull = (error: unknown) => error instanceof SandboxError && ["unavailable", "quota", "timeout", "outcome_unknown"].includes(error.code);

/** A placement choice, and whether the thread was to get a VM of its own. */
const chosen = (choice: Choice | null, thread: boolean) => choice && { ...choice, thread };

/** A VM to create: one of the repository's own snapshots with `init`, and for one of its threads alone with `thread`. */
interface NewVm {
  provider: ProviderId;
  size: VmSize;
  init?: InitScript;
  thread?: boolean;
}

/** Where a new top-level thread went. `notice` is set when that VM had no room for it, or is not on the provider it should be. */
export interface ThreadPlacement {
  vmId: string;
  notice: string | null;
}

/**
 * Who needs a VM that is not up yet: whoever asked with a signal does until it aborts. Once nobody does, the wake
 * preparing the VM stops, and so do the tries to get a machine for it.
 */
interface Wanted {
  by: Set<AbortSignal>;
  /** Someone asked who cannot leave, or the wake has to finish anyway. */
  kept: boolean;
  /** The provider is starting the machine, which cannot be cut short: only once it is up does it matter who is left. */
  starting?: boolean;
  nobody: AbortController;
}

interface Wake {
  promise: Promise<Backend>;
  /** The VM has its tools and sign-ins, so a repository can be cloned while its skills go over and T3 starts. */
  cloneable: PromiseWithResolvers<void>;
  /** Clones, and fetches of what they left out, running beside the wake. */
  clones: Set<Promise<unknown>>;
  /** Aborted when the wake fails, which stops its clones before the VM goes back to sleep. */
  failed: AbortController;
  /** OpenCode can use the VM before T3 starts. */
  prepared: PromiseWithResolvers<Box>;
  wanted: Wanted;
}

interface PlacementOptions {
  /** With a VM to fall back to, a failed create leaves no error card behind. */
  discardOnError?: boolean;
  signal?: AbortSignal;
  /** Aborts once whoever asked has left. Unlike `signal`, it stops only a wake nobody else needs. */
  leaving?: AbortSignal;
  /** T3 already knows the project, or registration is about to be sent. */
  onCommit?: () => void;
  /** What the current step is doing now, while a VM wakes. */
  detail?: (text: string) => void;
  /** OpenCode needs the VM prepared but does not wait for T3. */
  forOpenCode?: boolean;
  /** Told why, when the project got a VM on another provider than it should have. */
  onMoved?: (notice: string) => void;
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
  /** VMs being woken for OpenCode, with how many callers of `machine` wait: its server starts while the wake prepares the VM. */
  private readonly openCodeWakes = new Map<string, number>();
  /** Machines woken from a sleep that ends their processes, so nothing of OpenCode runs there until VM Bridge starts it. */
  private readonly restarted = new WeakSet<Box>();
  /** Machines VM Bridge started Codex's server on. A wake makes a new one, so an entry never outlives a sleep. */
  private readonly codexes = new WeakSet<Box>();
  /** OpenCode's preview, asked for as a wake for OpenCode starts: a new boxd route takes many seconds to answer. */
  private readonly openCodePreviews = new WeakMap<Box, Promise<Preview>>();
  /** When each OpenCode worktree's base branch was last fetched, by `<vmId>/<name>`. */
  private readonly baseFetchedAt = new Map<string, number>();
  /** Previews of the relay to dev servers' ports (see `portPreview`), by the machine they were made on, with the driver that made them. */
  private readonly relayPreviews = new WeakMap<Box, { driver: Driver; password: string; preview: Promise<Preview> }>();
  /** Connections `runningOpenCode` made to read OpenCode, for the machine they were made on. */
  private readonly openCodeReaders = new WeakMap<Box, Promise<OpenCodeServer>>();
  private readonly placing = new Map<string, Promise<string>>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly leases = new Map<string, number>();
  /** Checkouts still without their repository's other branches, by `vmId:path`, with whether the last fetch got them. */
  private readonly partial = new Map<string, Promise<boolean>>();
  /** Checkout folders picked for a clone not recorded yet, as `vmId:path` (see `reserveCheckout`). */
  private readonly checkoutsInFlight = new Set<string>();
  private readonly drivers = new Map<ProviderId, { signature: string; driver: Driver }>();
  /** The first VM started to read T3's configuration, shared by everyone asking at once. */
  private bootstrapping?: Promise<string>;
  /** Fingerprint of the sign-ins and variables VM Bridge last gave out to each kind of VM (see `credentialsKind`), once it has. */
  private readonly latest = new Map<string, string>();
  /** A live file update can succeed or fail independently of the credentials T3 started with. */
  private readonly installed = new WeakMap<Box, string>();
  /** Live credential writes currently in flight per VM, so sweep retries do not pile up on a stuck VM. */
  private readonly sharingCredentials = new WeakMap<Box, number>();
  /** VMs whose lock a credential write holds right now. */
  private readonly writing = new WeakSet<Box>();
  /** VMs whose T3 server could not be restarted for these sign-ins, so the idle sweep stops trying. */
  private readonly unrestartable = new Map<string, string>();
  /** The T3 version VMs should run, as last looked up: the pinned one or npm's latest. */
  private t3Target: string | null = null;
  /** VMs that could not move to this T3 version, so the idle sweep stops trying until a newer one comes out. */
  private readonly notUpdated = new Map<string, string>();
  /** The Codex auth.json each awake VM was last given, to tell which have yet to get the current one. */
  private readonly codexGiven = new WeakMap<Box, string>();
  /** VMs installing a new T3 version while the old one still serves. */
  private readonly installingT3 = new Set<string>();
  /** VMs being created before a thread needs them (see `createEarly`), by `provider:size`. */
  private readonly early = new Map<string, Promise<string>>();
  /** When creating one early last failed, by `provider:size`. */
  private readonly earlyFailedAt = new Map<string, number>();
  /** When adding a VM to each project last failed. */
  private readonly overflowFailedAt = new Map<string, number>();
  /** When each provider was last checked for untracked VMs, and the check running now. */
  private readonly reconciledAt = new Map<ProviderId, number>();
  private readonly reconciling = new Map<ProviderId, Promise<void>>();
  /** Creates that failed, by VM ID, until it is clear they left no VM behind (see `clearFailedCreates`). */
  private readonly failedCreates = new Map<string, { provider: ProviderId; at: number }>();
  /** VMs the provider had no machine for, such as AWS without spot capacity or a full Cubicle, when VM Bridge last tried each, and how often it tried again. */
  private readonly waiting = new Map<string, { at: number; tries: number; wanted: Wanted }>();
  /** VMs that would not wake at a bigger size, so they keep theirs until VM Bridge restarts. */
  private readonly notResized = new Set<string>();
  /** VMs whose machine the provider took back, or is about to, recorded once each until the VM connects again. */
  private readonly reclaimed = new Set<string>();
  /** VMs being created, woken or connected to, with their steps so far (see `step`) and how long it usually takes. */
  private readonly underway = new Map<string, { usualMs: number | null; steps: { name: string; part: StartPart; startedAt: number }[] }>();
  /** VMs `reconnect` is trying to connect to again. It puts them to sleep if it cannot. */
  private readonly reconnecting = new Map<string, Promise<void>>();
  /** VMs `watchRunning` found running and is connecting to. */
  private readonly foundRunning = new Set<string>();
  /** Awake or asleep VMs the user was told are low on disk space (see `diskRead`). */
  private readonly lowDisks = new Set<string>();
  /** The largest folders on VMs that could not wake for a full disk, and the one the user asked to delete on the next wake. */
  private readonly fullDisks = new Map<string, VmFolder[]>();
  private readonly deleting = new Map<string, string>();
  /**
   * VMs a project with a setup script is being set up on, by VM ID. It can show on the VM only once its script ran and it
   * is cloned, and no other repository may join before that.
   */
  private readonly settingUpFor = new Map<string, string>();
  /** The setup scripts that failed on a VM, by repository, until one works, the script changes or the VM goes. */
  private readonly initFailures = new Map<string, { vmId: string; projectId: string; script: string; reason: string }>();
  /** When each repository's script was started again after it failed on a VM, while it runs. */
  private readonly initRetries = new Map<string, number>();
  private closed = false;
  readonly bases: Bases;
  readonly githubApps: GitHubApps;
  /** The GitHub App tokens written to each machine, so they are written again only when they change. */
  private readonly githubWritten = new WeakMap<Box, string>();
  /** VMs that lack a GitHub App token now, reported once. */
  private readonly githubFailed = new Set<string>();
  /** Repositories being cloned to a VM, or cloned there for one command, which are none of its projects (yet). */
  private readonly cloning = new Map<string, Set<string>>();

  /** Pauses before each try to reconnect a VM whose T3 connection dropped. After the last, it is put to sleep. */
  reconnectPausesMs = [1_000, 5_000, 15_000];

  /**
   * Pauses before each try `retryWaiting` makes to wake a VM the provider had no machine for: a quick burst, since AWS
   * often has capacity again within seconds, then longer waits. The last repeats.
   */
  capacityPausesMs = [5_000, 5_000, 5_000, 60_000, 2 * 60_000];

  /** How long after a connection ended whoever was on it counts as gone. `vb` connects again within a few seconds. */
  leaveMs = 10_000;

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

  /** Why new VMs and wakes on a provider are refused now, such as a spent budget (see `Budget.refusal`). Null: they are not. */
  refusal: (provider: ProviderId) => string | null = () => null;

  /**
   * Reads a GitHub repository's vb-init.sh from its default branch, null when it has none. With `hadOne`, it makes sure
   * the file is gone rather than the repository hidden from the token. The bridge sets it.
   */
  readInitFile?: (repo: string, hadOne: boolean) => Promise<string | null>;

  private refuse(provider: ProviderId) {
    const reason = this.refusal(provider);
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
    this.githubApps = new GitHubApps(secrets);
    this.on("offline", (vmId) => this.opencodes.delete(vmId));
    this.bases = new Bases(
      store,
      (provider) => this.driver(provider),
      traffic,
      () => this.labels(),
      (provider) => this.settings.get("providers").includes(provider),
      (repository) => this.githubToken(repository),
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
      // Whoever held the VM may be the last who needed a wake still under way.
      const wanted = this.connecting.get(vmId)?.wanted;
      if (wanted) this.stopUnwanted(vmId, wanted);
    };
  }

  touch(vmId: string, now = Date.now()) {
    this.store.touchVm(vmId, now);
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

  /** Before the first `step` of a create, first start or wake, whose usual time the dashboard shows. */
  private beginSteps({ id, provider }: Pick<VmRow, "id" | "provider">, kind: VmStart["kind"]) {
    this.underway.set(id, { usualMs: median(this.store.recentWakeMs(provider, kind)), steps: [] });
  }

  /**
   * Says what a VM on its way up does from now on, in a few plain words, and what that waits on. The step before it ends
   * here, so a call goes right before the work it names. How long each took is saved with the create or wake.
   */
  private step(vmId: string, part: StartPart, name: string) {
    const { usualMs, steps } = this.underway.get(vmId) ?? { usualMs: null, steps: [] };
    this.underway.set(vmId, { usualMs, steps: [...steps, { name, part, startedAt: Date.now() }] });
    this.emit("wakeDetail", vmId, name);
    this.emit("changed");
  }

  /** Ends the last step, and gives how long each one took. */
  private endSteps(vmId: string): StartStep[] {
    const steps = this.underway.get(vmId)?.steps ?? [];
    this.underway.delete(vmId);
    return steps.map(({ name, part, startedAt }, index) => ({ name, part, ms: (steps[index + 1]?.startedAt ?? Date.now()) - startedAt }));
  }

  /** What a VM on its way up is doing, for the dashboard. */
  progress(vmId: string): VmProgress | null {
    const { usualMs, steps } = this.underway.get(vmId) ?? { usualMs: null, steps: [] };
    return steps.length > 0 ? { usualMs, steps: steps.map(({ name, startedAt }) => ({ name, startedAt })) } : null;
  }

  private labels() {
    return { vmbridge: this.settings.get("bridgeId").slice(0, 12) };
  }

  /** The size new VMs on a provider get unless a repository rule picks another. */
  private defaultSize(provider: ProviderId): VmSize {
    return this.settings.get("vmSizes")[provider] ?? providers[provider].defaultSize;
  }

  /** Minutes a provider's VMs sit idle before they sleep. */
  idleMinutes(provider: ProviderId) {
    return this.settings.get("providerIdleMinutes")[provider] ?? defaultIdleMinutes(provider);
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
  private available(url?: string): ProviderId {
    const preferred = this.settings.get("defaultProvider");
    if (!preferred) throw new NoProvider();
    return this.ready(preferred, url);
  }

  /** `wanted`, or while it sets up, another added provider that is ready. */
  private ready(wanted: ProviderId, url?: string): ProviderId {
    if (!this.settingUp(wanted)) return wanted;
    const [other] = this.standIns(wanted, url);
    if (!other) throw new SettingUp(wanted);
    return other;
  }

  /**
   * The other added providers that may take a new VM meant for `provider`: the default one first, then in the order they
   * were added. The user's own computers and the clouds never stand in for each other. One way would start to cost money
   * and send code away from those computers, the other would run agents on them, and nobody asked for either. With `url`,
   * only those that can keep to that repository's rule.
   */
  private standIns(provider: ProviderId, url?: string): ProviderId[] {
    const kept = ownVm(this.settings.get("repoRules"), url);
    const preferred = this.settings.get("defaultProvider");
    return this.settings
      .get("providers")
      .filter((other) => other !== provider && !this.settingUp(other) && isFree(other) === isFree(provider) && !this.cannotKeep(other, kept))
      .sort((a, b) => Number(b === preferred) - Number(a === preferred));
  }

  /** Why this provider's VMs cannot be kept to what a repository's rule asks. Null when they can. */
  private cannotKeep(provider: ProviderId, kept: OwnVm | null) {
    const { label, existingMachines, features } = providers[provider];
    if (kept?.separate && existingMachines) return `${kept.repo} is kept separate, and ${label} machines can hold files of other repositories. Pick another provider for it.`;
    if (kept?.internet && !features.limitsInternet) return `${kept.repo} has limited internet access, which ${label} cannot do. Pick another provider for it.`;
    return null;
  }

  /** The size a new VM kept to `kept` would get. Throws why there can be none of it now. */
  checkCreate(provider: ProviderId, size = this.defaultSize(provider), kept: OwnVm | null = null): VmSize {
    this.refuse(provider);
    if (!this.settings.get("providers").includes(provider)) throw new Error(`Add ${providers[provider].label} in Accounts first.`);
    if (this.settingUp(provider)) throw new SettingUp(provider);
    if (!hasSize(provider, size)) throw new Error(`${providers[provider].label} has no ${size} size.`);
    const problem = this.cannotKeep(provider, kept);
    if (problem) throw new Error(problem);
    return size;
  }

  /**
   * Creates a VM, on the default provider and size unless told otherwise. It is not started or connected yet. `url` is the
   * repository it is for, which it is kept to when its rule says so, or when it is made for one `thread` of it. One that
   * a move fills is kept to what the moving VM is (`own`). `recorded` gets its ID before the provider is asked for it.
   */
  async create(
    choice: {
      provider?: ProviderId;
      size?: VmSize;
      discardOnError?: boolean;
      signal?: AbortSignal;
      init?: InitScript;
      url?: string;
      thread?: boolean;
      own?: OwnVm | null;
      /** For ComputeSDK: the provider behind it to use, and its name. */
      at?: Target["at"];
      /** Why VM Bridge picked its provider and size. */
      reason?: string;
      deleteAt?: number;
      recorded?: (vmId: string) => void;
    } = {},
  ): Promise<VmRow> {
    choice.signal?.throwIfAborted();
    const provider = choice.provider ?? this.available(choice.url);
    const kept = choice.own ?? ownVm(this.settings.get("repoRules"), choice.url);
    const size = this.checkCreate(provider, choice.size, kept);
    const repo = choice.thread && choice.url ? githubName(choice.url)?.toLowerCase() : undefined;
    const own: OwnVm | null = repo ? { repo, ...kept, thread: true } : kept;
    if (own?.internet && !choice.own) {
      // Claude's own service may be the user's, at any address.
      const claude = URL.parse((await this.agents.vmSecrets()).anthropicBaseUrl ?? "")?.hostname;
      if (claude && hostPattern.test(claude)) own.internet.hosts = [...new Set([...own.internet.hosts, claude])];
    }
    const driver = this.driver(provider);
    const id = shortId();
    if (choice.deleteAt) this.deleteAt(id, choice.deleteAt);
    this.store.insertVm({ id, provider, name: autoName(id), size, state: "provisioning", createdAt: Date.now(), own, machine: choice.at?.name, reason: choice.reason });
    choice.recorded?.(id);
    this.emit("changed");
    return this.make(id, provider, size, driver, choice);
  }

  /**
   * Creates a VM its provider refused again, with the same provider and size. It keeps its ID, which is the provider's
   * key for it, so a VM the first try did make after all is found rather than made twice.
   */
  async createAgain(vmId: string): Promise<VmRow> {
    const vm = this.store.vm(vmId);
    if (!vm || vm.sandboxId || vm.state !== "error") throw new Error("Only a VM that was never created can be created again.");
    this.refuseDistrusted(vmId);
    this.refuse(vm.provider);
    if (!this.settings.get("providers").includes(vm.provider)) throw new Error(`Add ${providers[vm.provider].label} in Accounts first.`);
    if (this.settingUp(vm.provider)) throw new SettingUp(vm.provider);
    const driver = this.driver(vm.provider);
    // From here a VM with this key is the one wanted, not one a failed create left (see `clearFailedCreates`).
    this.failedCreates.delete(vmId);
    // It is free to pick another provider behind it this time.
    if (driver.market) this.store.updateVm(vmId, { machine: null, reason: null });
    this.setState(vmId, "provisioning");
    return this.make(vmId, vm.provider, vm.size, driver);
  }

  /** Has the provider create the VM of a row that says it is being created. */
  private make(id: string, provider: ProviderId, size: VmSize, driver: Driver, choice: { discardOnError?: boolean; signal?: AbortSignal; init?: InitScript; at?: Target["at"] } = {}): Promise<VmRow> {
    // Under the VM's lock, so deleting a VM that is still being created waits and then deletes it at the provider too.
    return this.exclusive(id, async () => {
      const started = performance.now();
      const watch = stopwatch("create", id);
      this.beginSteps({ id, provider }, "create");
      let box: Box;
      let based: boolean;
      try {
        ({ box, based } = await this.createBox(provider, driver, { key: id, size: sizeOf(provider, size), labels: this.labels(), ports: vmPorts, hosts: this.store.vm(id)?.own?.internet?.hosts, signal: choice.signal, at: choice.at?.id }, choice.init));
        watch.lap(based ? "provider create from base snapshot" : "provider create");
      } catch (error) {
        const steps = this.endSteps(id);
        if (!choice.signal?.aborted) this.store.recordStart({ id, provider, size, machine: choice.at?.name }, "create", Math.round(performance.now() - started), steps, shortReason(message(error)));
        this.failed("create VM", error, { vmId: id, provider });
        this.failedCreates.set(id, { provider, at: Date.now() });
        void this.clearFailedCreates();
        // Nothing at the provider is on record, so a caller with its own error report drops the row.
        if (choice.discardOnError || choice.signal?.aborted) {
          this.store.deleteVm(id);
          this.emit("changed");
        } else this.setState(id, "error", failureText(error, providers[provider].label));
        throw error;
      }
      const steps = this.endSteps(id);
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
      this.store.recordStart(vm, "create", durationMs, steps);
      return vm;
    });
  }

  /**
   * Deletes the VMs failed creates left at their providers, as when the provider made one but its answer was lost, so
   * none is billed unseen. Only a VM with the key of such a create is touched. A provider that is down cannot say, and
   * one may list a VM late, so each is looked for until a look some minutes later. A restart has `reconcile` do this.
   */
  async clearFailedCreates(now = Date.now()) {
    const labels = this.labels();
    const clear = async (provider: ProviderId) => {
      const driver = this.driver(provider);
      for (const sandbox of await driver.list(labels)) {
        const id = vmKey.exec(sandbox.key ?? "")?.[1];
        if (!id || this.failedCreates.get(id)?.provider !== provider || sandbox.labels.vmbridge !== labels.vmbridge) continue;
        // Under the VM's lock and asked again, as the user may be creating it again, which would find this one by its key.
        await this.exclusive(id, async () => {
          if (this.failedCreates.get(id)?.provider !== provider) return;
          await driver.destroy(sandbox.id);
          this.traffic.record({ kind: "provider", operation: "delete VM of a failed create", vmId: id, provider, status: "ok" });
        });
      }
      for (const [id, failed] of this.failedCreates) if (failed.provider === provider && now - failed.at >= failedCreateMs) this.failedCreates.delete(id);
    };
    const toAsk = new Set([...this.failedCreates.values()].map((failed) => failed.provider));
    // The next look tries again.
    await Promise.all([...toAsk].map((provider) => clear(provider).catch(() => {})));
  }

  /**
   * Creates a VM at the provider from the current base snapshot, or the plain way when there is none yet. Then starts
   * building a new snapshot when one is due. With `init`, the repository's own snapshot comes first.
   */
  private async createBox(provider: ProviderId, driver: Driver, input: CreateVm, init?: InitScript): Promise<{ box: Box; based: boolean }> {
    const { signal, key: vmId } = input;
    // Leftover VMs can hold the last VM the provider allows.
    signal?.throwIfAborted();
    this.step(vmId, "provider", "Checking for leftover VMs");
    await this.bases.reap(provider);
    signal?.throwIfAborted();
    if (Date.now() - (this.reconciledAt.get(provider) ?? -Infinity) >= reconcileEveryMs) await this.reconcile(provider);
    signal?.throwIfAborted();
    // Without the t3 version there is no telling which snapshot is current. Opening the VM will report the failure.
    const version = await this.t3Version().catch(() => null);
    signal?.throwIfAborted();
    this.step(vmId, "provider", `Waiting for ${providers[provider].label}`);
    if (!version) return { box: await driver.create(input), based: false };
    let created: { box: Box; based: boolean } | undefined;
    let tried = false;
    /** Snapshots to build, the plain one first: a repository's starts from it. */
    const due: (InitScript | undefined)[] = [];
    for (const own of init ? [init, undefined] : [undefined]) {
      if (created && !due.length) break;
      const choice = this.bases.choose(provider, input.size.id, version, own);
      let rebuild = choice.rebuild;
      if (choice.from && !created) {
        tried = true;
        try {
          created = { box: await driver.create(input, choice.from), based: true };
        } catch (error) {
          signal?.throwIfAborted();
          this.failed("create VM from base snapshot", error, { vmId, provider });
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
      if (tried) this.step(vmId, "provider", "Trying without the base snapshot");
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
   * does not hold it. New VMs start from the previous snapshot meanwhile, and VMs that ran T3 before move to it in the
   * idle sweep, just before they sleep. When npm cannot be reached, the next check tries again.
   */
  async checkT3(retry = false) {
    await this.t3Version(true).catch(() => {});
    this.prepareBases(retry);
    await this.prepareRepos();
  }

  /**
   * Whether a VM stays on a newer T3 than VMs take on their own, such as one chosen in Settings and cleared since: an
   * older T3 may not read the data a newer one wrote. A chosen version always applies.
   */
  private keepsT3(vm: VmRow, version: string) {
    return !this.settings.get("t3Version") && vm.t3Version !== null && isNewer(vm.t3Version, version);
  }

  /**
   * The T3 version a VM moves to just before it next sleeps. Null when it runs that one or a newer one already, never
   * started T3 (it installs the current one as it does), or could not move to it.
   */
  t3Update(vm: VmRow): { version: string; installing: boolean } | null {
    const version = this.t3Target;
    if (!version || !vm.t3Version || vm.t3Version === version || this.keepsT3(vm, version) || this.notUpdated.get(vm.id) === version) return null;
    return { version, installing: this.installingT3.has(vm.id) };
  }

  /** Concurrent callers share a wake. Only the last one leaving can stop it (see `Wanted`). */
  ensure(vmId: string, signal?: AbortSignal): Promise<Backend> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const ready = this.backend(vmId);
    if (ready) return Promise.resolve(ready);
    const reserved = this.reserved(vmId);
    if (reserved) return Promise.reject(new Error(reserved));
    const wanted = this.join(vmId, signal) ?? this.want(vmId, { by: new Set(), kept: false, nobody: new AbortController() }, signal);
    const wake = this.connecting.get(vmId);
    return wake?.wanted === wanted ? wake.promise : this.start(vmId, wanted);
  }

  /** Counts the caller among those who need a VM that is waking or waits for a machine. Undefined when it does neither. */
  join(vmId: string, signal?: AbortSignal) {
    const wanted = this.connecting.get(vmId)?.wanted ?? this.waiting.get(vmId)?.wanted;
    return wanted && !wanted.nobody.signal.aborted ? this.want(vmId, wanted, signal) : undefined;
  }

  /** Whether the wake running now is only being stopped, as everyone who needed it left. */
  stoppingWake(vmId: string) {
    return this.connecting.get(vmId)?.wanted.nobody.signal.aborted ?? false;
  }

  private want(vmId: string, wanted: Wanted, signal?: AbortSignal) {
    if (!signal) wanted.kept = true;
    else if (!wanted.by.has(signal)) {
      wanted.by.add(signal);
      signal.addEventListener(
        "abort",
        () => {
          wanted.by.delete(signal);
          this.stopUnwanted(vmId, wanted);
        },
        { once: true },
      );
    }
    return wanted;
  }

  private stopUnwanted(vmId: string, wanted: Wanted) {
    if (wanted.starting || wanted.kept || wanted.by.size || this.leased(vmId)) return;
    const waiting = this.waiting.get(vmId)?.wanted === wanted;
    if (!waiting && this.connecting.get(vmId)?.wanted !== wanted) return;
    // A wake under way puts the VM back to sleep itself.
    wanted.nobody.abort();
    if (!waiting) return;
    this.waiting.delete(vmId);
    this.reclaimed.delete(vmId);
    if (this.store.vm(vmId)?.state !== "error") return;
    this.setState(vmId, "sleeping");
    this.emit("wakeFailed", vmId, "Wake cancelled.");
  }

  /** Starts a wake. One being cancelled finishes its cleanup under the VM lock first. */
  private start(vmId: string, wanted: Wanted) {
    const prepared = Promise.withResolvers<Box>();
    prepared.promise.catch(() => {});
    const wake: Wake = {
      cloneable: Promise.withResolvers(),
      clones: new Set(),
      failed: new AbortController(),
      prepared,
      wanted,
      promise: this.exclusive(vmId, () => this.open(vmId, wake)).finally(() => {
        if (this.connecting.get(vmId) === wake) this.connecting.delete(vmId);
      }),
    };
    wake.promise.catch(prepared.reject);
    this.connecting.set(vmId, wake);
    return wake.promise;
  }

  /**
   * The VM running and prepared, for OpenCode: it does not wait for T3, which the wake goes on starting meanwhile. What
   * the wake does until then goes to `detail`, and nothing after, so T3's steps never show. Fails at once when `signal`
   * aborts, so a launch that left does not hold up the next one, which can share the wake.
   */
  async machine(vmId: string, detail?: (text: string) => void, signal?: AbortSignal): Promise<Box> {
    signal?.throwIfAborted();
    const ready = this.prepared.has(vmId) && this.boxes.get(vmId);
    if (ready) return ready;
    // The wake goes straight on to T3 once prepared, before this stops listening, so nothing after that is passed on.
    const forward = (id: string, text: string) => {
      if (id === vmId && !this.prepared.has(vmId)) detail?.(text);
    };
    this.on("wakeDetail", forward);
    this.openCodeWakes.set(vmId, (this.openCodeWakes.get(vmId) ?? 0) + 1);
    try {
      const wake = this.ensure(vmId, signal);
      wake.catch(() => {});
      const preparing = this.connecting.get(vmId)?.prepared;
      if (preparing) {
        if (!signal) return await preparing.promise;
        const left = Promise.withResolvers<never>();
        signal.addEventListener("abort", () => left.reject(signal.reason), { once: true });
        return await Promise.race([preparing.promise, left.promise]);
      }
      await wake;
      const box = this.boxes.get(vmId);
      if (!box) throw new Error(`VM ${vmId} is not awake.`);
      return box;
    } finally {
      this.off("wakeDetail", forward);
      const others = (this.openCodeWakes.get(vmId) ?? 1) - 1;
      if (others) this.openCodeWakes.set(vmId, others);
      else this.openCodeWakes.delete(vmId);
    }
  }

  /** Whether OpenCode can use the VM now, without waking it. */
  machineReady(vmId: string) {
    return this.prepared.has(vmId) && this.boxes.has(vmId);
  }

  /** `ensure`, passing on what the wake is doing to `detail` while it runs, even when another caller started it. */
  async ensureTelling(vmId: string, detail?: (text: string) => void, signal?: AbortSignal) {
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
   * Records the VM's own machine, for providers that price VMs one by one (such as AWS), in the background. Its prices can
   * change on every wake, such as a spot price or a new public address, and usage bills intervals at them (see usage.ts).
   * The VM takes the machine's name when it has one, so it shows as the instance the user knows, unless the user gave it
   * another here.
   */
  private saveMachine(vmId: string, driver: Driver, sandboxId: string) {
    if (!driver.machine) return;
    void driver
      .machine(sandboxId)
      .then(({ name, ...machine }) => {
        const vm = this.store.vm(vmId);
        if (!vm) return;
        this.store.updateVm(vmId, name && !vm.named ? { ...machine, name } : machine);
        this.emit("changed");
      })
      .catch((error: unknown) => this.failed("read VM prices", error, { vmId, provider: driver.id }));
  }

  /** Gives a VM the user's name for it, or with an empty one, its automatic name back. */
  rename(vmId: string, name: string) {
    this.store.updateVm(vmId, { name: name || autoName(vmId), named: name !== "" });
    this.emit("changed");
    const vm = this.store.vm(vmId);
    // AWS's own name for it, which takes a moment to read.
    if (!name && vm?.sandboxId) this.saveMachine(vmId, this.driver(vm.provider), vm.sandboxId);
  }

  /** Throws why a wake cannot even start, such as a spent budget, for callers that do not wait for `ensure` to say so. */
  checkWake(vmId: string) {
    // A wake waits for a VM that is still being created.
    const creating = this.store.vmState(vmId) === "provisioning" && this.locks.has(vmId);
    if (this.backend(vmId) || creating) return;
    const reserved = this.reserved(vmId);
    if (reserved) throw new Error(reserved);
    const { vm, wasAsleep } = this.wakeable(vmId);
    if (wasAsleep) this.refuse(vm.provider);
  }

  private wakeable(vmId: string) {
    const vm = this.store.vm(vmId);
    if (!vm) throw new Error(`VM ${vmId} does not exist.`);
    if (vm.distrustedAt !== null) throw new NotTrusted(vm.name);
    if (vm.state === "gone") throw new Error("This VM was removed from the provider. Start a new thread to get a new VM.");
    if (!vm.sandboxId) throw new Error(`VM ${vmId} was never created at the provider.`);
    // Asleep (or never started) until now, so nothing runs there that restarting T3, or putting it back to sleep, could interrupt.
    // Not one found running: an agent may be at work there, whatever is on record.
    const found = this.foundRunning.has(vmId);
    const wasAsleep = !found && (vm.lastSleptAt ?? 0) >= (vm.lastConnectedAt ?? 0);
    return { vm, sandboxId: vm.sandboxId, found, wasAsleep };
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
    const { vm, sandboxId, found, wasAsleep } = this.wakeable(vmId);
    // A VM that was up may have work to go on with, so a reconnect finishes whoever leaves.
    if (!wasAsleep) wake.wanted.kept = true;
    const signal = wasAsleep ? wake.wanted.nobody.signal : undefined;
    // A just-created VM is already running. Even a queued cancellation must put it to sleep.
    if (vm.state !== "provisioning") signal?.throwIfAborted();
    if (wasAsleep) this.refuse(vm.provider);
    this.setState(vmId, "starting");
    this.emit("waking", vmId, wasAsleep);
    const kind = vm.lastConnectedAt === null ? "start" : "wake";
    if (wasAsleep) this.beginSteps(vm, kind);
    const started = performance.now();
    const watch = stopwatch("wake", vmId);
    let box: Box | undefined;
    // Looked up while the VM wakes, and awaited below only by a VM that never ran T3. One that did wakes on the version it
    // has, as an update takes many seconds: the idle sweep updates it once nobody waits. The lookup tells that sweep.
    const latest = this.t3Version();
    latest.catch(() => {});
    try {
      const driver = this.driver(vm.provider);
      this.step(vmId, "provider", `Waiting for ${providers[vm.provider].label}`);
      if (signal?.aborted) {
        box = this.boxes.get(vmId);
        signal.throwIfAborted();
      }
      // Asked for while the VM wakes, so they are there once it takes its sign-ins.
      if (this.githubApps.active) void this.githubTokens(vmId);
      const { checkpoint } = vm;
      const wakeAt = (size: VmShape) => driver.wake({ key: vm.id, size, labels: this.labels(), ports: vmPorts, hosts: vm.own?.internet?.hosts, sandboxId, checkpoint });
      wake.wanted.starting = true;
      try {
        const bigger = await this.wakeSize(vm);
        if (bigger) {
          try {
            box = await wakeAt(bigger);
            // The reason from its creation has the old size's price, and so have the prices, until `saveMachine` reads the new ones.
            this.store.updateVm(vmId, { size: bigger.id, runningHourly: null, asleepHourly: null, reason: `Moved up to ${bigger.memoryGb} GB because its project needed more memory.` });
          } catch (error) {
            this.failed(`wake VM with ${bigger.memoryGb} GB`, error, { vmId, provider: vm.provider });
            this.notResized.add(vmId);
          }
        }
        box ??= await wakeAt(sizeOf(vm.provider, vm.size));
      } finally {
        wake.wanted.starting = false;
        this.stopUnwanted(vmId, wake.wanted);
      }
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
      this.refuseDistrusted(vmId);
      if (vm.own?.internet) await this.checkInternet(vm.provider, driver, box.id, vm.own.internet.hosts);
      this.boxes.set(vmId, box);
      this.saveMachine(vmId, driver, box.id);
      if (wasAsleep && !(driver.keepsMemory?.(vm.checkpoint) ?? providers[vm.provider].features.keepsMemory)) this.restarted.add(box);
      const woken = box;
      const folder = this.deleting.get(vmId);
      if (folder) {
        this.step(vmId, "vm", `Deleting ${folder}`);
        await deleteFolder(box, folder);
        this.traffic.record({ kind: "system", operation: `Deleted ${folder}`, vmId });
        watch.lap("delete folder");
      }
      this.fullDisks.delete(vmId);
      const version = vm.t3Version ?? (await latest);
      const backend = await this.withRoom(vmId, box, signal, async () => {
        // A T3 server still running from before VM Bridge restarted may be in the middle of a turn: then the idle sweep restarts it later.
        const connecting = this.connect(vm, woken, version, async (preview, descriptor) => {
          if (wasAsleep || !vm.t3Token) return true;
          const environmentId = descriptor ? (JSON.parse(descriptor) as { environmentId?: string }).environmentId : undefined;
          const shell = await new Backend(vmId, preview, vm.t3Token, this.openSocket, environmentId).json<Shell>("/api/orchestration/shell").catch(() => null);
          return Boolean(shell && !hasLiveWork(shell)) && !(await agentBusy(woken).catch(() => true));
        }, watch, wake);
        return connecting.catch(async (error: unknown) => {
          // The VM is ready but its T3 is not, such as one too old for this VM Bridge to talk to. Then this wake waits for the
          // update after all. Not on a reconnect, where agents may be working, and OpenCode may have started one by now.
          const update = wasAsleep && this.prepared.has(vmId) ? await latest.catch(() => version) : version;
          if (update === version || this.keepsT3(vm, update)) throw error;
          return this.connect(vm, woken, update, async () => !(await agentBusy(woken).catch(() => true)), watch, wake);
        });
      });
      watch.done();
      const steps = this.endSteps(vmId);
      this.touch(vmId);
      const durationMs = Math.round(performance.now() - started);
      this.traffic.record({ kind: "provider", operation: "wake VM", vmId, status: "ok", durationMs });
      // A reconnect to a VM that kept running is not a start.
      if (wasAsleep) this.store.recordStart(this.store.vm(vmId) ?? vm, kind, durationMs, steps);
      this.reclaimed.delete(vmId);
      if (this.waiting.delete(vmId)) {
        this.emit("back", vmId);
        this.emit("notice", { tag: vmId, title: `${this.store.vm(vmId)?.name ?? vm.name} is up`, body: "You can continue your work on it." });
      }
      return backend;
    } catch (error) {
      const steps = this.endSteps(vmId);
      // Nothing may still write to the VM as it goes back to sleep. Their hold on it goes too, so it is not taken for use below.
      wake.failed.abort(error);
      await Promise.allSettled(wake.clones);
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
      const reason = isNoCapacity(error) ? `${error.message} ${error.hint}` : failureText(error, providers[vm.provider].label);
      // Once per wait for a machine: `retryWaiting` tries for as long as it takes.
      if (wasAsleep && !(isNoCapacity(error) && this.waiting.has(vmId))) this.store.recordStart(vm, kind, Math.round(performance.now() - started), steps, shortReason(reason));
      if (error instanceof DiskFull) this.fullDisks.set(vmId, error.folders);
      // For how likely the provider is to take the VM back (see spot-risk.ts): each time it took the machine back, once,
      // even when the warning was missed, and each time it had no machine to start, once per wait. Only a provider of the
      // user's own machines takes them back, so elsewhere no room says nothing about that.
      if (isTakenBack(error) && !this.reclaimed.has(vmId)) {
        this.reclaimed.add(vmId);
        this.store.recordVmEvent(vm, "reclaim");
      } else if (isNoCapacity(error) && !isTakenBack(error) && !this.waiting.has(vmId)) {
        const { label, existingMachines } = providers[vm.provider];
        if (existingMachines) this.store.recordVmEvent(vm, "no_capacity");
        // Once per wait. The "is up" notice above ends it, under the same tag.
        this.emit("notice", { tag: vmId, title: `${label} is taking longer to start ${vm.name}`, body: `${label} has no room for it right now. VM Bridge keeps trying.` });
      }
      // Kept trying by `retryWaiting`. Any other failure ends the wait: a person asks again.
      if (isNoCapacity(error)) this.waiting.set(vmId, { at: Date.now(), tries: this.waiting.get(vmId)?.tries ?? 0, wanted: wake.wanted });
      else this.waiting.delete(vmId);
      // T3 failed after OpenCode or Codex started using the VM: it stays up for them, and the idle sweep puts it to sleep
      // once it has been idle as long as any failed VM.
      const usedByAgent = this.prepared.has(vmId) && (this.leased(vmId) || this.opencodes.has(vmId) || Boolean(box && this.codexes.has(box)));
      if (!usedByAgent) this.prepared.delete(vmId);
      // No agent ever ran on a VM whose first setup never finished.
      const unused = vm.lastConnectedAt === null && !vm.opencodePassword;
      if (error instanceof SandboxError && error.code === "not_found") {
        // The provider listed it as running a moment ago, so one "not found" does not give it up.
        if (found) this.setState(vmId, vm.state, vm.error);
        else this.markGone(vmId);
      } else {
        // It may have failed before T3 answered, which is what else marks a VM as up for the idle sweep.
        if (wasAsleep && usedByAgent) this.store.updateVm(vmId, { lastConnectedAt: Date.now() });
        // Woken but unusable: put it back to sleep so it does not run, and bill, outside the idle sweep.
        if (box && (wasAsleep || unused) && !usedByAgent) await this.sleepBox(vmId, this.driver(vm.provider), box).catch((sleepError) => this.failed("sleep VM", sleepError, { vmId, provider: vm.provider }));
        // The dashboard lists the folders itself.
        this.setState(vmId, "error", error instanceof DiskFull ? "Disk full." : reason);
      }
      this.emit("wakeFailed", vmId, reason);
      throw error;
    }
  }

  /**
   * Runs `connect`, and when a full disk fails it, clears the caches VM Bridge made on the VM and tries once more. A wake
   * starts by writing the sign-ins, so otherwise nobody could get into a full VM to free space.
   */
  private async withRoom(vmId: string, box: Box, signal: AbortSignal | undefined, connect: () => Promise<Backend>) {
    try {
      return await connect();
    } catch (error) {
      // Connecting again could stop an OpenCode that already works there. Before the VM is prepared, none does.
      const usedByOpenCode = this.prepared.has(vmId) && this.opencodes.has(vmId);
      this.refuseDistrusted(vmId);
      if (signal?.aborted || usedByOpenCode || !(await isDiskFull(box, error))) throw error;
    }
    this.step(vmId, "vm", "Disk full, clearing VM Bridge's caches");
    this.traffic.record({ kind: "system", operation: "Disk full, clearing VM Bridge's caches", vmId });
    await box.run(clearCaches, { timeoutMs: 120_000 }).catch(() => {});
    try {
      return await connect();
    } catch (error) {
      if (signal?.aborted || !(await isDiskFull(box, error))) throw error;
      // On a machine that is not only VM Bridge's, what fills the disk is the user's own, and none of it is offered for deletion.
      const provider = this.store.vm(vmId)?.provider;
      if (provider && providers[provider].staysOn) throw new DiskFull([]);
      this.step(vmId, "vm", "Disk full, finding the largest folders");
      throw new DiskFull(await largestFolders(box));
    }
  }

  /** The largest folders on a VM that could not wake for a full disk, or null when its last wake got further. */
  fullDisk(vmId: string) {
    return this.fullDisks.get(vmId) ?? null;
  }

  /**
   * Deletes one of the `fullDisk` folders, as the user confirmed, and wakes the VM. The delete is part of the wake this
   * starts, the only way into the VM, and is dropped with it: no later wake may delete anything.
   */
  deleteFolder(vmId: string, path: string) {
    if (this.backend(vmId) || this.connecting.has(vmId) || !this.fullDisk(vmId)?.some((folder) => folder.path === path)) {
      throw new FolderNotListed("That folder is no longer listed. Look at the VM again.");
    }
    this.deleting.set(vmId, path);
    return this.ensure(vmId).finally(() => this.deleting.delete(vmId));
  }

  /** Tells the user when a VM's disk runs low, once until it has had clear room again. */
  diskRead(vmId: string, { total, used }: Usage) {
    const free = total - used;
    if (free >= minDiskFree + 2 ** 30) this.lowDisks.delete(vmId);
    if (free >= minDiskFree || this.lowDisks.has(vmId)) return;
    this.lowDisks.add(vmId);
    this.emit("notice", {
      tag: `disk-${vmId}`,
      title: `${this.store.vm(vmId)?.name ?? "A VM"} is low on disk space`,
      body: `${(free / 2 ** 30).toFixed(1)} GB is free. New threads go to other VMs until it has ${minDiskFree / 2 ** 30} GB.`,
    });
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
    /** Restarts T3 whatever `idle` says of the VM. OpenCode goes on. */
    restartT3 = false,
  ): Promise<Backend> {
    const signal = wake?.wanted.kept ? undefined : wake?.wanted.nobody.signal;
    signal?.throwIfAborted();
    this.refuseDistrusted(vm.id);
    // Resolve the provider URL while reading credentials and preparing the checkout.
    if (this.openCodeWakes.has(vm.id)) {
      const preview = this.openCodePreview(vm.provider, box);
      preview.catch(() => {});
      this.openCodePreviews.set(box, preview);
    }
    this.step(vm.id, "vm", vm.t3Version && vm.t3Version !== version ? `Updating T3 to ${version}` : "Preparing the VM");
    // Codex on a VM that still has a refresh token (see `adoptCodex`) may have used it while VM Bridge could not reach
    // it. Refreshing here with the one that retired would fail, so take the VM's first. Otherwise `prepareVm` keeps the
    // newer file.
    if (this.agents.codexDue() && this.getsCodex(vm)) {
      const codexAuth = await readCodexAuth(box);
      if (codexAuth) await this.agents.adoptCodex(codexAuth, vm.id);
      watch.lap("read Codex sign-in");
    }
    const credentials = await this.credentialsFor(vm.id);
    const fingerprint = credentialsFingerprint(credentials, this.store.encryption);
    signal?.throwIfAborted();
    // Woken for OpenCode on a VM it ran on before, so its files and sign-ins are there: it starts beside the preparing.
    const early = this.openCodeWakes.has(vm.id) && vm.opencodePassword && !this.opencodes.has(vm.id) ? this.openCodeFlight(vm.id, () => {}, box) : undefined;
    // Before they are sent, as a write that fails can still have reached the VM.
    this.noteGiven(vm.id, credentials);
    // A preview failure must not let cleanup race a command still writing to the VM.
    const preparing = prepareVm(box, version, credentials, fingerprint, signal);
    const previewing = box.preview(t3Port);
    previewing.catch(() => {});
    const setup = await preparing;
    this.installed.set(box, fingerprint);
    this.githubWritten.set(box, JSON.stringify(credentials.githubTokens));
    signal?.throwIfAborted();
    this.refuseDistrusted(vm.id);
    const preview = await previewing;
    signal?.throwIfAborted();
    watch.lap("prepare VM, preview URL");
    let codexAuth = credentials.codexAuthJson;
    if (setup.codexAuth && this.getsCodex(vm)) {
      await this.agents.adoptCodex(setup.codexAuth, vm.id);
      // Replaced either way: adopted, by the same tokens without the refresh token, and otherwise by VM Bridge's own.
      codexAuth = (await this.credentials(vm)).codexAuthJson;
      if (codexAuth) await writeCodexAuth(box, codexAuth);
      watch.lap("adopt Codex sign-in");
    }
    if (codexAuth) this.codexGiven.set(box, codexAuth);
    signal?.throwIfAborted();
    wake?.cloneable.resolve();
    // The VM knows best which of its checkouts still lack branches.
    for (const key of this.partial.keys()) if (key.startsWith(`${vm.id}:`)) this.partial.delete(key);
    for (const path of setup.partialClones) void this.fetchRest(vm.id, path, wake);
    // Before T3 starts, so no agent on a woken VM runs with old skills: T3 goes on by itself with turns a stop cut short
    // and with automations that are due. Where it never ran it has none, so there it starts beside them, below.
    const firstStart = vm.lastConnectedAt === null;
    if (!firstStart && (await this.syncSkills(vm.id, box, setup.skillsManifest))) watch.lap("sync skills");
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
      // So does Codex's server.
      restart = await Promise.all([stopOpenCode(box), stopCodex(box)]).then(
        () => true,
        (error: unknown) => {
          this.failed("stop OpenCode or Codex", error, { vmId: vm.id, provider: vm.provider });
          return false;
        },
      );
    }
    signal?.throwIfAborted();
    // From here T3 startup must finish.
    if (wake) wake.wanted.kept = true;
    // Ready for OpenCode, which starts while T3 does. After stopping OpenCode above, so that never stops one started now.
    const prepared = (firstStart ? this.syncSkills(vm.id, box, setup.skillsManifest) : Promise.resolve()).then(() => {
      this.prepared.add(vm.id);
      wake?.prepared.resolve(box);
      this.emit("prepared", vm.id);
      // Only now, though T3 started beside the skills: until they are there, the VM is still being prepared.
      this.step(vm.id, "t3", "Starting T3");
    });
    // Both finish before a failure of either puts the VM back to sleep.
    const [started, synced] = await Promise.allSettled([startT3(box, vm.t3Token, restart || restartT3, setup.t3), prepared]);
    if (synced.status === "rejected") throw synced.reason;
    if (started.status === "rejected") throw started.reason;
    let server = started.value;
    watch.lap(firstStart ? "start T3, session, sync skills" : "start T3, session");
    if (server.descriptor.orchestrationProtocolVersion !== 2) {
      throw new Error(`T3 ${version} speaks orchestration protocol ${server.descriptor.orchestrationProtocolVersion}. VM Bridge supports 2.`);
    }
    if (restart && server.credentials !== fingerprint) this.unrestartable.set(vm.id, fingerprint);
    if (restart && server.version && server.version !== version) this.notUpdated.set(vm.id, version);
    let backend = new Backend(vm.id, preview, server.token, this.openSocket, server.descriptor.environmentId);
    this.step(vm.id, "t3", "Waiting for T3 to answer");
    try {
      if (!setup.t3.descriptor || restart || restartT3) await previewAnswers(preview);
      try {
        await backend.connect();
      } catch (error) {
        if (!(error instanceof TokenRejected)) throw error;
        server = await startT3(box, null);
        backend = new Backend(vm.id, preview, server.token, this.openSocket, server.descriptor.environmentId);
        await backend.connect();
      }
      watch.lap("open T3 socket");
      this.step(vm.id, "t3", "Reading T3's settings");
      this.refuseDistrusted(vm.id);
      // The version the server runs, which stays the older one while a busy VM waits to restart.
      this.store.updateVm(vm.id, { t3Token: server.token, t3Version: server.version ?? version, t3Credentials: server.credentials, lastConnectedAt: Date.now() });
      await this.onConnect(vm.id, backend);
      this.refuseDistrusted(vm.id);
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

  /** True when an awake VM's T3 server runs with older sign-ins or variables than VM Bridge now gives out. */
  stale(vmId: string) {
    const vm = this.store.vm(vmId);
    if (!vm) return false;
    const latest = this.latest.get(this.credentialsKind(vm));
    return Boolean(latest && vm.t3Credentials !== latest && this.unrestartable.get(vmId) !== latest);
  }

  /** True when a VM, awake or asleep, has yet to start T3 with the current sign-ins and variables. */
  behind(vm: VmRow) {
    const latest = this.latest.get(this.credentialsKind(vm));
    const box = this.boxes.get(vm.id);
    return Boolean(latest && ((vm.t3Credentials !== null && vm.t3Credentials !== latest) || (box && this.installed.get(box) !== latest)));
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
      const credentials = await this.credentialsFor(vmId);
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
          this.noteGiven(vmId, credentials);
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
      try {
        await this.reconnectT3(vm, backend, operation, () => this.connect(vm, box, version, async () => true));
      } catch (error) {
        // It wakes on the T3 it had, and does not try this one again before every sleep.
        if (version !== vm.t3Version) {
          this.notUpdated.set(vmId, version);
          this.store.updateVm(vmId, { t3Version: vm.t3Version });
        }
        throw error;
      }
    });
  }

  /** True while a live credential write is in flight on this VM, so the idle sweep does not queue behind it. */
  writingCredentials(vmId: string) {
    const box = this.boxes.get(vmId);
    return Boolean(box && this.writing.has(box));
  }

  /** Restarts T3 on an awake VM because someone asked to, whatever runs in it. */
  restartNow(vmId: string) {
    return this.exclusive(vmId, async () => {
      const vm = this.store.vm(vmId);
      const backend = this.backend(vmId);
      const box = this.boxes.get(vmId);
      if (!vm || !backend || !box) throw new Error("This VM is not awake.");
      const version = vm.t3Version ?? (await this.t3Version());
      await this.reconnectT3(vm, backend, "restart T3", () => this.connect(vm, box, version, async () => false, undefined, undefined, true));
    });
  }

  /** Takes an awake VM's connection away while `connect` makes a new one, for requests arriving meanwhile to wait for. */
  private async reconnectT3(vm: VmRow, backend: Backend, operation: string, connect: () => Promise<Backend>) {
    const vmId = vm.id;
    const started = performance.now();
    this.backends.delete(vmId);
    this.setState(vmId, "starting");
    await backend.close();
    try {
      await connect();
      this.traffic.record({ kind: "system", operation, vmId, status: "ok", durationMs: Math.round(performance.now() - started) });
    } catch (error) {
      this.setState(vmId, "error", message(error));
      this.traffic.record({ kind: "system", operation, vmId, status: "error" });
      this.emit("offline", vmId);
      throw error;
    } finally {
      this.endSteps(vmId);
    }
  }

  /**
   * The last lines T3 printed on a VM, without secrets. Null when VM Bridge has no running machine for it: it is never
   * woken for this, but one whose T3 stopped answering can still be read.
   */
  async t3Log(vmId: string): Promise<string | null> {
    const vm = this.store.vm(vmId);
    const box = this.boxes.get(vmId);
    if (!vm || !box) return null;
    const { githubTokens = [], env, codexAuthJson, claudeOAuthToken, anthropicAuthToken, opencodeApiKey } = await this.credentialsFor(vmId);
    // The saved GitHub tokens also where an app took its place, as T3 may have started with it.
    const github = [...this.savedTokens(), ...githubTokens].map(({ token }) => token);
    const known = [vm.t3Token, vm.opencodePassword, ...github, claudeOAuthToken, anthropicAuthToken, opencodeApiKey];
    return readT3Log(box, [...known.filter((value) => typeof value === "string"), ...Object.values(env ?? {}), ...strings(codexAuthJson && JSON.parse(codexAuthJson))]);
  }

  /** Writes the current sign-ins to every awake VM now. Git uses them at once; agents once T3 restarts. */
  async shareCredentials(retryOnly = false): Promise<void> {
    const awake = this.connected().flatMap((vmId) => {
      const box = this.boxes.get(vmId);
      const vm = this.store.vm(vmId);
      if (!box || !vm) return [];
      if (retryOnly && (this.installed.get(box) === this.latest.get(this.credentialsKind(vm)) || (this.sharingCredentials.get(box) ?? 0) > 0)) return [];
      return [{ vmId, box }];
    });
    for (const { box } of awake) this.sharingCredentials.set(box, (this.sharingCredentials.get(box) ?? 0) + 1);
    const release = (box: Box) => {
      const remaining = (this.sharingCredentials.get(box) ?? 1) - 1;
      if (remaining > 0) this.sharingCredentials.set(box, remaining);
      else this.sharingCredentials.delete(box);
    };
    // Once for each kind, so VMs behind on them show it even when none is awake.
    if (!retryOnly || awake.length) await this.checkCredentials().catch((error: unknown) => {
      for (const { box } of awake) release(box);
      throw error;
    });
    await Promise.all(
      awake.map(({ vmId, box }) =>
        this.exclusive(vmId, async () => {
          if (this.boxes.get(vmId) !== box || !this.backend(vmId)) return;
          const credentials = await this.credentialsFor(vmId);
          const fingerprint = credentialsFingerprint(credentials, this.store.encryption);
          this.noteGiven(vmId, credentials);
          // A failed program may already have replaced some files, even if the next edit restores the old settings.
          this.installed.delete(box);
          this.writing.add(box);
          try {
            await writeCredentials(box, credentials, fingerprint);
          } finally {
            this.writing.delete(box);
          }
          this.installed.set(box, fingerprint);
          this.githubWritten.set(box, JSON.stringify(credentials.githubTokens));
          if (credentials.codexAuthJson) this.codexGiven.set(box, credentials.codexAuthJson);
        })
          .catch(() => this.traffic.record({ kind: "provider", operation: "write sign-ins", vmId, status: "error" }))
          .finally(() => {
            release(box);
            this.emit("changed");
          }),
      ),
    );
  }

  /** The skills and instructions a VM should have now. */
  skillState(vm: VmRow) {
    return this.skills.state({ memory: this.canGrow(vm) });
  }

  /**
   * Brings a VM's skills and instructions up to date.
   * `manifest` is the VM's skills manifest when the caller read it already. Returns whether anything changed on the VM.
   */
  private async syncSkills(vmId: string, box: Box, manifest?: string | null) {
    const vm = this.store.vm(vmId);
    if (!vm) return false;
    const state = this.skillState(vm);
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
    if (state === "ready" || state === "busy") {
      const flight = this.reconnect(vmId).finally(() => {
        if (this.reconnecting.get(vmId) === flight) this.reconnecting.delete(vmId);
      });
      this.reconnecting.set(vmId, flight);
    }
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
   * holds the VM meanwhile, or when the connection drops, as work may have started on the VM since: `reconnect` sees to
   * that. Once a sleep goes ahead, new requests wait for it and wake the VM again.
   * Resolves to whether this call put it to sleep: false when it was dropped, or the VM slept already.
   */
  sleep(vmId: string, idle?: (backend: Backend) => Promise<boolean>): Promise<boolean> {
    return this.exclusive(vmId, async () => {
      // One the user does not trust stops all the same, as its move ends (see `Moves.dismiss`).
      if (this.store.vm(vmId)?.distrustedAt === null) this.checkMoving(vmId);
      // Put to sleep, it no longer waits for a machine. An idle sleep may still be refused: it leaves the tries going,
      // and its provider taking it back is not told about twice.
      if (!idle) {
        this.waiting.delete(vmId);
        this.reclaimed.delete(vmId);
      }
      const vm = this.store.vm(vmId);
      const backend = this.backends.get(vmId);
      // A checkpoint means the sandbox is already gone, such as after a failed wake put the VM back to sleep.
      if (!vm?.sandboxId || vm.checkpoint || vm.state === "sleeping" || vm.state === "gone") return false;
      const started = performance.now();
      const driver = this.driver(vm.provider);
      const connecting = this.boxes.get(vmId) ?? driver.connect(vm.sandboxId);
      const box = await Promise.resolve(connecting).catch((error: unknown) => {
        // Nobody may take it for stopped while its machine is out of reach.
        if (vm.distrustedAt !== null) this.setState(vmId, "error", message(error));
        throw error;
      });
      if (idle && !(backend?.open && (await idle(backend)) && backend.open)) return false;
      // Nothing may wait between this check and taking the backend away, or new work could start on a closing socket.
      if (idle && this.leased(vmId)) return false;
      this.reclaimed.delete(vmId);
      this.backends.delete(vmId);
      // Not ready from here, so a wake asked for while the sleep finishes waits for it and wakes the VM again.
      this.prepared.delete(vmId);
      this.store.updateVm(vmId, { sleepWhenDone: false });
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
        this.store.recordVmEvent(vm, "sleep_failed");
        throw error;
      }
    });
  }

  /**
   * Why nothing may start on a VM now: it is moving to another provider, a move is filling it, or a move left it behind
   * (see moves.ts). Null when something may.
   */
  reserved(vmId: string): string | null {
    const move = this.store.moveWith(vmId);
    const name = this.store.vmLabel(vmId)?.name;
    if (move?.newVmId === vmId) return `${name} holds an unfinished copy of another VM.`;
    if (move && ["stopping", "copying", "checking"].includes(move.step)) return `${name} is moving to ${providers[move.provider].label}. Try again once it is there.`;
    return this.store.vm(vmId)?.movedTo ? `${name} moved to another provider. This old VM stays asleep until you delete it.` : null;
  }

  /** The running move a VM is part of: neither of its VMs may sleep or go until it ends. */
  moving(vmId: string): MoveRow | null {
    const move = this.store.moveWith(vmId);
    return move && !["switching", "failed", "done"].includes(move.step) ? move : null;
  }

  /** Throws while a VM is part of a running move. */
  checkMoving(vmId: string) {
    const move = this.moving(vmId);
    if (move) throw new Error(`${this.store.vmLabel(move.vmId)?.name} is moving to ${providers[move.provider].label}. Cancel the move first.`);
  }

  /**
   * Installs on the machine of a new VM what `vm` needs to go on there, and gives it the current sign-ins, without
   * starting T3. It gets the T3 the VM would move to before its next sleep, as nobody uses it during a move either.
   */
  async install(newVmId: string, box: Box, vm: VmRow, signal?: AbortSignal) {
    const { provider } = this.store.vm(newVmId)!;
    if (vm.own?.internet) await this.checkInternet(provider, this.driver(provider), box.id, vm.own.internet.hosts);
    const version = this.t3Update(vm)?.version ?? vm.t3Version ?? (await this.t3Version());
    const credentials = await this.credentialsFor(vm.id);
    signal?.throwIfAborted();
    this.noteGiven(newVmId, credentials);
    await prepareVm(box, version, credentials, credentialsFingerprint(credentials, this.store.encryption), signal);
  }

  /** Runs the setup scripts of a VM's repositories on the machine it moves to: what they installed outside /workspace does not move. */
  async installToolsOf(vmId: string, box: Box, signal?: AbortSignal) {
    for (const project of this.store.projects()) {
      if (project.vms.some((entry) => entry.vmId === vmId && entry.checkoutPath)) await this.installTools(vmId, project, () => {}, signal, box);
    }
  }

  /** Hands the machine of a new VM to the move that fills it. From here it counts as awake, for its cost and the idle sweep. */
  fill(vmId: string): Box {
    const vm = this.store.vm(vmId);
    const box = this.boxes.get(vmId);
    if (!vm || !box) throw new Error(`VM ${vmId} was not created.`);
    this.boxes.delete(vmId);
    this.store.updateVm(vmId, { lastConnectedAt: Date.now() });
    this.saveMachine(vmId, this.driver(vm.provider), box.id);
    this.emit("changed");
    return box;
  }

  /**
   * Hands the machine of an awake VM to its move. `idle` runs as for `sleep`, and `taken` in the same moment as the
   * connection goes, so nothing starts there in between. Null when something runs on it.
   */
  detach(vmId: string, idle: (backend: Backend) => Promise<boolean>, taken: () => void): Promise<Box | null> {
    return this.exclusive(vmId, async () => {
      const backend = this.backend(vmId);
      const box = this.boxes.get(vmId);
      if (!backend || !box || !(await idle(backend)) || this.leased(vmId) || this.backend(vmId) !== backend) return null;
      taken();
      this.backends.delete(vmId);
      this.boxes.delete(vmId);
      this.prepared.delete(vmId);
      // Not asleep, so streams wait for the VM and messages for it are held (see `Hub.holdsMessage`).
      this.setState(vmId, "starting");
      await backend.close();
      this.emit("offline", vmId);
      return box;
    });
  }

  /** Puts a VM on the machine its move filled, and that VM on the old machine, with `record` in the same transaction. */
  swapMachines(vmId: string, newVmId: string, record: () => void) {
    this.store.swapMachines(vmId, newVmId, record);
    for (const id of [vmId, newVmId]) {
      this.unrestartable.delete(id);
      this.notUpdated.delete(id);
    }
    this.emit("changed");
  }

  private refuseDistrusted(vmId: string) {
    const vm = this.store.vm(vmId);
    if (vm && vm.distrustedAt !== null) throw new NotTrusted(vm.name);
  }

  private noteGiven(vmId: string, credentials: VmCredentials) {
    this.store.recordGiven(vmId, givenBy(credentials, this.store.encryption));
  }

  /**
   * Cuts a VM off because the user does not trust it: from here nothing is sent to it and nothing wakes it (see
   * `wakeable`), and it is stopped, also when something else starts it again (see `stopAgain`). Its files stay. The
   * secrets VM Bridge made for it go, so copies of them open nothing, and all that is open to it ends. The same goes for
   * the VMs a move left with its files, which could be used again once this one is deleted.
   */
  async distrust(vmId: string) {
    const vm = this.store.vm(vmId);
    if (!vm || vm.distrustedAt !== null) return;
    // It got its sign-ins before VM Bridge noted them, so it counts as having what every VM gets now.
    if (vm.t3Credentials !== null && this.store.given(vmId).length === 0) {
      this.noteGiven(vmId, { ...(await this.credentials(vm)), githubTokens: this.limits(vm)?.github === false ? [] : this.savedTokens() });
    }
    this.store.setDistrusted(vmId, Date.now());
    this.store.updateVm(vmId, { t3Token: null, opencodePassword: null });
    // One made for a single command stays too, until the user deletes it.
    const { [vmId]: _temporary, ...temporary } = this.settings.get("temporaryVms");
    this.settings.set("temporaryVms", temporary);
    this.traffic.record({ kind: "system", operation: "VM marked as not trusted", vmId, status: "ok" });
    void this.githubApps.revoke(vmId);
    // Now, rather than once a wake or update running on it lets go of its lock below.
    const backend = this.backends.get(vmId);
    this.backends.delete(vmId);
    this.prepared.delete(vmId);
    this.boxes.delete(vmId);
    this.fullDisks.delete(vmId);
    this.connecting.get(vmId)?.failed.abort(new NotTrusted(vm.name));
    this.emit("distrusted", vmId);
    await backend?.close();
    this.emit("offline", vmId);
    this.emit("changed");
    for (const copy of this.store.copies(vmId)) void this.distrust(copy.id).catch(() => {});
    await this.sleep(vmId);
  }

  /** Stops a VM the user does not trust that something else started. It is never connected to for this, nor deleted. */
  private stopAgain({ id, provider }: VmRow) {
    this.traffic.record({ kind: "system", operation: "VM that is not trusted was started again, stopping it", vmId: id, provider });
    // One that may run, as `sleep` skips those asleep. The idle sweep tries again should this fail.
    this.setState(id, "error", "Something started it again.");
    void this.sleep(id).catch(() => {});
  }

  /** Takes `distrust` back. The VM stays asleep until something needs it, and gets the current sign-ins as it wakes. */
  trust(vmId: string) {
    for (const { id } of this.store.copies(vmId)) this.store.setDistrusted(id, null);
    this.store.setDistrusted(vmId, null);
    this.emit("changed");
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
   * sleep once idle. One the user does not trust is stopped instead.
   */
  async watchMachines(now = Date.now()) {
    // Only providers whose machines VM Bridge does not own can start without it.
    const watched = this.store.vms().filter((vm) => providers[vm.provider].existingMachines && !providers[vm.provider].staysOn && (!vm.movedTo || vm.distrustedAt !== null) && (this.waiting.has(vm.id) || vm.state === "sleeping"));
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
      if (vm.distrustedAt !== null) {
        this.stopAgain(vm);
        continue;
      }
      if (!waiting) this.traffic.record({ kind: "system", operation: "VM started outside VM Bridge, connecting", vmId: id, provider: vm.provider });
      this.retry(id, now, waiting?.tries ?? 0);
    }
  }

  /**
   * Connects to VMs that run, and cost money, while VM Bridge thinks they do not or lost them: a wake timed out after the
   * machine started, a sleep or delete failed, or VM Bridge restarted during a sleep. Connected, the idle sweep puts them
   * to sleep once idle. Only a VM its provider says is running counts: one left out of the answer, or no answer at all,
   * says nothing. Each provider is asked once, and only while it has a VM VM Bridge is not connected to. One the user
   * does not trust is stopped instead.
   */
  async watchRunning(now = Date.now()) {
    const unconnected = () => this.store.vms().filter((vm) => this.mayRunUnseen(vm, now));
    const watch = async (provider: ProviderId) => {
      const states = await this.driver(provider).states(this.labels());
      // Read again: a wake, sleep or delete may have started or finished meanwhile.
      for (const vm of unconnected()) {
        if (vm.provider !== provider || !vm.sandboxId || states.get(vm.sandboxId) !== "running") continue;
        if (vm.distrustedAt !== null) {
          this.stopAgain(vm);
          continue;
        }
        if (vm.movedTo) {
          // Left behind by a move, so nothing may use it. Its provider woke it, or never put it to sleep.
          this.traffic.record({ kind: "system", operation: "Old VM runs, putting it back to sleep", vmId: vm.id, provider });
          this.setState(vm.id, "starting");
          void this.sleep(vm.id).catch(() => {});
          continue;
        }
        this.traffic.record({ kind: "system", operation: "VM runs without a connection, connecting", vmId: vm.id, provider });
        // Should connecting fail, the idle sweep gives it a whole idle period from now, but only once.
        if (vm.state !== "error" || !mayBeAwake(vm)) this.touch(vm.id);
        this.foundRunning.add(vm.id);
        void this.ensure(vm.id)
          .catch(() => {})
          .finally(() => this.foundRunning.delete(vm.id));
      }
    };
    await Promise.all(
      [...new Set(unconnected().map((vm) => vm.provider))].map((provider) =>
        watch(provider).catch((error: unknown) =>
          this.traffic.record({ kind: "system", operation: "look for running VMs", provider, status: "error", reason: message(error) }),
        ),
      ),
    );
  }

  /** Whether a VM could be running with no connection and nothing else about to connect to it or put it to sleep. */
  private mayRunUnseen(vm: VmRow, now: number) {
    // A checkpoint means its sandbox is gone.
    if (this.closed || !vm.sandboxId || vm.checkpoint || vm.state === "gone") return false;
    // Its move looks after it.
    if (!vm.movedTo && vm.distrustedAt === null && this.reserved(vm.id)) return false;
    if (this.backend(vm.id) || this.locks.has(vm.id) || this.connecting.has(vm.id) || this.reconnecting.has(vm.id)) return false;
    // `retryWaiting` and `watchMachines` look after these.
    if (this.waiting.has(vm.id) || (vm.state === "sleeping" && providers[vm.provider].existingMachines)) return false;
    // Left for the next look when only just created, so about to be woken, or put to sleep, so perhaps still stopping.
    return Math.max(vm.createdAt, vm.lastSleptAt ?? 0) < now - watchRunningMs;
  }

  private retry(id: string, now: number, tries: number) {
    // A wake, sleep or other change running now, or one that finished meanwhile.
    if (!this.store.vm(id)?.sandboxId || this.closed || this.locks.has(id) || this.connecting.has(id) || this.backend(id)) return;
    // Waiting, so the wake says it is back. A machine that started without VM Bridge is connected to whoever leaves.
    const wanted = this.waiting.get(id)?.wanted ?? { by: new Set(), kept: true, nobody: new AbortController() };
    this.waiting.set(id, { at: now, tries, wanted });
    void this.start(id, wanted).catch((error: unknown) => {
      // Refused before it reached the provider: nothing to wait for until someone asks again.
      if (error instanceof BudgetReached) this.waiting.delete(id);
    });
  }

  /**
   * Looks for awake VMs whose provider is about to take their machine back, as AWS does with a spot instance two minutes
   * ahead, and tells (`reclaiming`), so their threads are saved while the machine still runs. No work is stopped: T3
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
          body: "In about 2 minutes. Its threads are saved, and any work running on it goes on once it is back.",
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
    const password = this.vmPassword(vmId);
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
   * Whether an agent may be running on an awake VM now, in OpenCode, `vb codex` or Claude Code's terminal. Asks the VM,
   * so callers ask only when the answer matters. A VM that could not be asked counts as busy, as T3 counts when it cannot
   * be asked. One kept up for an agent after T3 failed is asked too, but there no answer means nobody can use it.
   */
  async openCodeBusy(vmId: string) {
    const backend = this.backend(vmId);
    const box = backend || this.prepared.has(vmId) ? this.boxes.get(vmId) : undefined;
    if (!box) return false;
    return agentBusy(box, (at) => {
      // Sleep detaches the backend before sampling timers. Ignore outstanding probes from the previous connection.
      if (this.backend(vmId) !== backend) return;
      if (this.store.snapshot<number>(vmId, "opencode_due") !== at) this.store.saveSnapshot(vmId, "opencode_due", at);
    }).catch(() => Boolean(backend));
  }

  /** The VM's own password, made on first use. */
  private vmPassword(vmId: string) {
    const kept = this.store.openCodeVm(vmId)?.opencodePassword;
    if (kept) return kept;
    const password = newToken();
    this.store.updateVm(vmId, { opencodePassword: password });
    return password;
  }

  /**
   * Starts Codex's server on an awake VM unless it runs already, with the relay that reaches it. Like OpenCode, it is
   * never woken for: callers wait for `machine` first.
   */
  codex(vmId: string, detail: (text: string) => void = () => {}) {
    return this.exclusive(`codex:${vmId}`, async () => {
      const box = this.machineReady(vmId) ? this.boxes.get(vmId) : undefined;
      if (!box) throw new Error(`VM ${vmId} is not awake.`);
      const release = this.lease(vmId, { touch: false });
      const started = performance.now();
      try {
        const starting = startCodex(box, this.vmPassword(vmId), detail);
        const preview = this.portPreview(vmId, codexPort);
        // Reported only once Codex is done starting, which needs the lease and the lock until then.
        preview.catch(() => {});
        await starting;
        this.codexes.add(box);
        await preview;
        this.touch(vmId);
        this.traffic.record({ kind: "provider", operation: "start Codex", vmId, status: "ok", durationMs: Math.round(performance.now() - started) });
      } catch (error) {
        this.traffic.record({ kind: "provider", operation: "start Codex", vmId, status: "error", reason: message(error) });
        throw error;
      } finally {
        release();
      }
    });
  }

  /** Opens a socket to Codex's server on an awake VM. Fails while none runs there. */
  async codexSocket(vmId: string) {
    const password = this.store.openCodeVm(vmId)?.opencodePassword;
    const preview = password ? await this.portPreview(vmId, codexPort) : null;
    if (!preview) throw new Error(`Codex does not run on VM ${vmId}.`);
    const target = previewTarget(preview, "/");
    target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
    return this.openSocket(target, { ...preview.headers, authorization: `Bearer ${password}` }, 15_000);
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

  /**
   * Deletes the VM at the provider. Its projects keep their other VMs, or get a new one next time. With `ready`, only when
   * that says so, asked with the VM still connected, and no request holds the VM. Returns whether it went ahead.
   */
  destroy(vmId: string, ready?: (backend: Backend, box: Box) => Promise<boolean>) {
    return this.exclusive(vmId, async () => {
      const vm = this.store.vm(vmId);
      if (!vm) return true;
      this.checkMoving(vmId);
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
      this.cloning.delete(vmId);
      void this.githubApps.revoke(vmId);
      for (const [repo, failure] of this.initFailures) if (failure.vmId === vmId) this.initFailures.delete(repo);
      this.settingUpFor.delete(vmId);
      if (vm.sandboxId && vm.state !== "gone") await this.driver(vm.provider).destroy(vm.sandboxId);
      // A VM asleep as a checkpoint has no sandbox left, only the checkpoint.
      if (vm.checkpoint) await this.driver(vm.provider).deleteCheckpoint(vm.checkpoint);
      this.store.deleteVm(vmId);
      this.store.recordVmEvent(vm, "delete");
      this.traffic.record({ kind: "provider", operation: "delete VM", vmId, vmName: vm.name, provider: vm.provider, status: "ok" });
      // A replaced base snapshot this VM was made from may only now be deletable.
      void this.bases.sweep(vm.provider).catch(() => {});
      this.emit("offline", vmId);
      this.emit("changed");
      return true;
    });
  }

  /**
   * Has a VM deleted at `at`, unless something holds it awake then. Saved, so a VM made for one command goes even when
   * VM Bridge stops before the command ends.
   */
  deleteAt(vmId: string, at: number) {
    this.settings.set("temporaryVms", { ...this.settings.get("temporaryVms"), [vmId]: at });
  }

  /** Whether a VM was made for one command and goes after it, so nothing else may be put on it. */
  temporary(vmId: string) {
    return vmId in this.settings.get("temporaryVms");
  }

  /** Deletes the VMs whose time from `deleteAt` has come. One the provider would not delete is tried again later. */
  deleteExpired(now = Date.now()) {
    const saved = Object.entries(this.settings.get("temporaryVms"));
    const kept = saved.filter(([vmId]) => this.store.vmState(vmId) !== null);
    if (kept.length < saved.length) this.settings.set("temporaryVms", Object.fromEntries(kept));
    for (const [vmId, at] of kept) {
      if (now < at || this.leased(vmId)) continue;
      this.deleteAt(vmId, now + deleteAgainMs);
      this.traffic.record({ kind: "system", operation: "Deleting a VM made for one command", vmId });
      void this.destroy(vmId).catch((error: unknown) => this.failed("delete VM", error, { vmId, provider: this.store.vm(vmId)?.provider }));
    }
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
      return vm && vm.distrustedAt === null && !vm.own?.thread && this.mayHold(project.url, vm);
    });
  }

  /**
   * Where a new VM for this repository may go when `provider` is down or full (see `standIns`). Nowhere when its rule
   * names a provider: that says where its code may go, and a provider being down does not change it.
   */
  private alternatives(url: string, provider: ProviderId): { provider: ProviderId; size: VmSize }[] {
    const rule = this.ruleFor(url);
    if (rule?.provider && this.settings.get("providers").includes(rule.provider)) return [];
    return this.standIns(provider, url)
      .map((other) => ({ provider: other, size: rule?.size && hasSize(other, rule.size) ? rule.size : this.defaultSize(other) }));
  }

  /** `placement` while every provider is ready. Null before one is added. */
  private usualPlacement(url: string): { provider: ProviderId; size: VmSize } | null {
    const rule = this.ruleFor(url);
    const provider = rule?.provider && this.settings.get("providers").includes(rule.provider) ? rule.provider : this.settings.get("defaultProvider");
    return provider && { provider, size: rule?.size && hasSize(provider, rule.size) ? rule.size : this.defaultSize(provider) };
  }

  /** What the repository's rule asks for that can be had now. */
  private rule(url: string): { provider?: ProviderId; size?: VmSize } {
    const rule = this.ruleFor(url);
    const provider = rule?.provider && this.settings.get("providers").includes(rule.provider) && !this.settingUp(rule.provider) ? rule.provider : undefined;
    return { provider, size: rule?.size ?? undefined };
  }

  /** Provider and size for a new VM holding this repository: its rule, else the defaults. */
  placement(url: string): { provider: ProviderId; size: VmSize } {
    const rule = this.ruleFor(url);
    // A rule naming a provider that was removed since falls back to the default, and one still setting up to its stand-in.
    const ruled = rule?.provider && this.settings.get("providers").includes(rule.provider) ? rule.provider : null;
    const provider = ruled ? this.ready(ruled, url) : this.available(url);
    // A rule's size is for its provider, or the default provider when it names none, which can change since.
    const size = rule?.size && hasSize(provider, rule.size) ? rule.size : this.defaultSize(provider);
    return { provider, size };
  }

  /** A VM of exactly this provider and size, new or shared. */
  private exactly(target: Target): Plan {
    // A VM on the user's own machine has no size to match: it is whatever the machine is.
    const anySize = providers[target.provider].existingMachines;
    return { targets: [target], picked: false, shares: (vm) => vm.provider === target.provider && (anySize || vm.size === target.size) };
  }

  /**
   * Where a new VM goes. With "Pick the VM for me" on, every added provider is compared (see picker.ts), and with
   * ComputeSDK every one behind it. What the message asked for wins over the repository's rule, which wins over the
   * pick. The user's own machines (AWS) are used only when one of those names them: VM Bridge learns their price as they start.
   * Nor does it pick between the user's own computers and the clouds (see `standIns`), or a provider that cannot keep to the
   * repository's rule.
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

    const kept = ownVm(this.settings.get("repoRules"), project?.url);
    const like = named ?? this.settings.get("defaultProvider");
    const allowed = (named ? [named] : this.settings.get("providers")).filter(
      (provider) =>
        !providers[provider].existingMachines && !this.settingUp(provider) && (!like || isFree(provider) === isFree(like)) && !this.cannotKeep(provider, kept),
    );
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
      picked: true,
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
    if (!vm.checkpoint || !this.canGrow(vm) ) return null;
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
    if (this.notResized.has(vm.id) || sizeOf(vm.provider, vm.size).memoryGb >= mostGb || !this.driver(vm.provider).resizes?.()) return false;
    return !this.projectsOn(vm.id).some((project) => this.rule(project.url).size);
  }

  /**
   * Creates a VM at the first picked target that works, and returns its ID. All but the last must also wake, so that a
   * provider whose VMs do not come up is left for the next one. The last is left for the caller to wake, unless the caller
   * has another way out (`discardOnError`): then no broken VM may be left behind.
   */
  private async createFirst(project: ProjectRow | null, targets: Target[], progress: (detail: string) => void, options: PlacementOptions, made: Pick<NewVm, "init" | "thread"> = {}): Promise<string> {
    const { signal, leaving, detail, forOpenCode } = options;
    const create = async (target: Target, discardOnError?: boolean) => {
      progress(`Creating a VM on ${target.at?.name ?? providers[target.provider].label}`);
      return (await this.create({ ...target, ...made, url: project?.url, signal, discardOnError })).id;
    };
    const last = options.discardOnError ? undefined : targets.at(-1);
    const tried = last ? targets.slice(0, -1) : targets;
    // Every wake needs T3's version, which npm has, so without it no provider is to blame.
    if (tried.length) await this.t3Version();
    let failure: unknown;
    for (const target of tried) {
      let vmId: string | undefined;
      try {
        vmId = await create(target, true);
        // No other repository joins it before the caller has set it up (see `mayShare`).
        if (project && made.init) this.settingUpFor.set(vmId, project.id);
        // Register our interest before publishing progress, which can synchronously cancel this wake.
        const waking = forOpenCode ? this.machine(vmId, detail) : this.ensureTelling(vmId, detail, signal);
        progress(this.wakeStep(vmId));
        await waking;
        return vmId;
      } catch (error) {
        if (vmId) this.settingUpFor.delete(vmId);
        signal?.throwIfAborted();
        leaving?.throwIfAborted();
        if (error instanceof BudgetReached) throw error;
        failure = error;
        // Made a moment ago and never up, so it holds nothing. Unless something else already waits for it.
        if (vmId && !this.leased(vmId) && !this.projectsOn(vmId).length) await this.discard(vmId, target.provider);
        this.traffic.record({ kind: "system", operation: `${target.at?.name ?? providers[target.provider].label} could not start a VM, trying the next choice`, status: "error" });
      }
    }
    if (!last) throw failure;
    return create(last);
  }

  /** Deletes a VM that never worked. One the provider would not delete now is tried again later (see `deleteExpired`). */
  private async discard(vmId: string, provider: ProviderId) {
    await this.destroy(vmId).catch((error: unknown) => {
      this.failed("delete VM", error, { vmId, provider });
      this.deleteAt(vmId, Date.now() + deleteAgainMs);
    });
  }

  /** Creates a VM outside of placing a project: on the default provider, or when VM Bridge picks, the best one for the project. */
  async createAny(project: ProjectRow | null = null, options: PlacementOptions = {}) {
    if (this.settings.get("pickVms")) {
      const plan = await this.plan(project);
      if (plan.picked) return this.createFirst(project, plan.targets, () => {}, options);
    }
    return (await this.create({ url: project?.url, discardOnError: options.discardOnError, signal: options.signal })).id;
  }

  /** A VM to read T3's configuration from when none is cached: any existing VM, or a new one. Concurrent callers share one. */
  any(): Promise<string> {
    const added = this.settings.get("providers");
    const vms = this.store.vms().filter((vm) => added.includes(vm.provider) && vm.state !== "gone" && vm.distrustedAt === null && vm.sandboxId && !vm.own && !this.temporary(vm.id) && !this.reserved(vm.id));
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
      /** The thread's first message, which can ask for a machine. Read here only, never kept. */
      message?: string;
      placed: (vmId: string) => void;
      progress: (detail: string) => void;
    },
  ): Promise<ThreadPlacement> {
    const { only, message: text, placed, progress, forOpenCode, signal, leaving } = options;
    return this.exclusive(`project:${projectId}`, async () => {
      let moved: string | null = null;
      const onMoved = (notice: string) => void (moved = notice);
      // A thread that starts from a branch only some VMs have goes there, whatever it asks for.
      let wish = only ? null : await this.wish(text);
      let unmet: string | null = null;
      const primary = await this.placePrimary(projectId, progress, { ...options, onMoved, discardOnError: wish !== null }, wish).catch((error: unknown) => {
        signal?.throwIfAborted();
        leaving?.throwIfAborted();
        if (!wish || error instanceof BudgetReached) throw error;
        wish = null;
        unmet = unmetWish;
        return this.placePrimary(projectId, progress, { ...options, onMoved });
      });
      // VMs that failed to wake or set up during this placement.
      const failed = new Set<string>();
      for (;;) {
        signal?.throwIfAborted();
        // A wake stopped because the launch left is no failed VM to replace with another.
        leaving?.throwIfAborted();
        const project = this.project(projectId);
        const wished = wish && (await this.plan(project, wish).catch(() => null));
        const choice = this.threadChoice(project, failed, only, forOpenCode, wished);
        if (wish && (!wished || !choice)) {
          wish = null;
          unmet = unmetWish;
          continue;
        }
        if (!choice) throw new Error("None of this project's VMs could start, and VM Bridge could not add one.");
        if (choice.kind === "create") {
          let vmId: string | undefined;
          try {
            vmId = await this.addVm(project, progress, wished ?? (await this.plan(project)), { ...options, onMoved, discardOnError: true }, choice.thread);
            await this.setUp(vmId, projectId, progress, options).finally(() => this.settingUpFor.delete(vmId!));
            signal?.throwIfAborted();
            this.overflowFailedAt.delete(projectId);
            placed(vmId);
            return { vmId, notice: unmet ?? moved };
          } catch (error) {
            signal?.throwIfAborted();
            leaving?.throwIfAborted();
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
        const shared = choice.thread ? "VM Bridge could not add a VM for this thread, so it shares one." : moved;
        return { vmId, notice: unmet ?? (choice.room ? shared : busyNotice(choice.load)) };
      }
    });
  }

  /**
   * Where `placeThread` puts a new thread now: one of the project's VMs (`failed` left out), or a new one. VMs of another
   * provider or size than the repository's rule names now get no new threads, unless no VM like that can be added. Those
   * the repository may not go on now, as once it is kept separate, never do. With `wished`, the thread asked for a machine,
   * and only VMs that are one count, whatever the rule names.
   */
  private threadChoice(project: ProjectRow, failed: ReadonlySet<string>, only?: ReadonlySet<string>, forOpenCode = false, wished?: Plan | null): (Choice & { thread: boolean }) | null {
    const all = project.vms.flatMap(({ vmId }) => {
      const vm = this.store.vm(vmId);
      return vm && vm.state !== "gone" && vm.distrustedAt === null && this.mayHold(project.url, vm) ? [vm] : [];
    });
    const usable = (vms: VmRow[]) => vms.filter((vm) => !failed.has(vm.id));
    const holders = only ? usable(all).filter((vm) => only.has(vm.id)) : [];
    // A new VM would not have the branch either.
    if (holders.length) return chosen(choose(holders.map(this.load), false), false);
    if (only && project.vms.some(({ vmId }) => only.has(vmId)) && !all.some((vm) => only.has(vm.id))) {
      throw new Error("This branch is only on a VM this repository no longer uses for new threads. Push it there first.");
    }
    const rule = this.ruleFor(project.url);
    const target = wished ? wished.targets[0]! : this.newVmTarget(project.url);
    const retryAt = wished ? -Infinity : (this.overflowFailedAt.get(project.id) ?? -Infinity) + overflowRetryMs;
    // Picking VMs looks past the default provider, whose machines may all be in use, unless the rule names it.
    const full = !wished && target !== null && (!this.settings.get("pickVms") || rule?.provider === target.provider) && this.full(target.provider);
    const mayAdd = target !== null && Date.now() >= retryAt && !full;
    // The user's own machines are not made new for anything.
    const thread = !forOpenCode && rule?.vmPerThread === true && !(target && providers[target.provider].existingMachines);
    const shared = all.filter((vm) => !vm.own?.thread);
    if (thread && mayAdd && all.length - shared.length < maxThreadVms) return { kind: "create", thread };
    const suited = wished ? shared.filter(wished.shares) : target ? shared.filter((vm) => this.suits(project.url, vm, target)) : shared;
    const canCreate = !thread && mayAdd && (wished ? shared : suited).length < maxVmsPerProject;
    const candidates = usable(suited);
    return chosen(choose((candidates.length || canCreate || wished ? candidates : usable(shared)).map(this.load), canCreate), thread);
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
   * project set up, else the one `placeThread` would choose. Null when placement would create a VM, or there is no project.
   */
  nextThreadVm(projectId: string): string | null {
    const project = this.store.project(projectId);
    const primary = project && this.home(project);
    if (!project || !primary) return null;
    if (!primary.checkoutPath) return primary.vmId;
    const choice = this.threadChoice(project, new Set());
    if (choice?.kind === "use") return choice.load.vmId;
    // Where it goes when VM Bridge picks takes a look at every provider, and its first message may ask for a machine.
    const target = choice && !choice.thread && !this.settings.get("pickVms") && this.newVmTarget(project.url);
    return (target && this.sharedVm(project, this.exactly(target).shares)) || null;
  }

  /**
   * Starts creating the VM `placeThread` would create for this project's next thread, which then takes it, or waits for
   * it. Does nothing when a VM has room, or one like it is being created already. Unused, it sleeps once idle, with room
   * for any later thread. One that may hold only this repository, or starts with its tools, waits for the thread itself.
   */
  createEarly(projectId: string) {
    const project = this.store.project(projectId);
    if (!project || this.settings.get("pickVms") || !this.home(project)?.checkoutPath || this.nextThreadVm(projectId)) return;
    if (ownVm(this.settings.get("repoRules"), project.url) || this.initScript(project.url)) return;
    const choice = this.threadChoice(project, new Set());
    const target = this.newVmTarget(project.url);
    if (choice?.kind !== "create" || choice.thread || !target) return;
    const { provider, size } = target;
    const key = `${provider}:${size}`;
    const retryAt = (this.earlyFailedAt.get(key) ?? -Infinity) + overflowRetryMs;
    if (this.early.has(key) || Date.now() < retryAt) return;
    this.traffic.record({ kind: "system", operation: "Creating a VM early: new thread", provider });
    const creating = this.create({ provider, size, discardOnError: true })
      .then((vm) => vm.id)
      .finally(() => this.early.delete(key));
    this.early.set(key, creating);
    creating.then(
      // One that cannot be set up counts as this project's attempt, as when a thread added it.
      (vmId) => this.ensure(vmId).catch(() => this.overflowFailedAt.set(projectId, Date.now())),
      // Typing on does not try again. The thread still does, as another provider may have room.
      () => this.earlyFailedAt.set(key, Date.now()),
    );
  }

  private project(projectId: string): ProjectRow {
    const project = this.store.project(projectId);
    if (!project) throw new Error("Unknown project.");
    return project;
  }

  private async placePrimary(projectId: string, progress: (detail: string) => void, options: PlacementOptions, wish?: Wish | null): Promise<string> {
    const { signal, leaving } = options;
    signal?.throwIfAborted();
    leaving?.throwIfAborted();
    const project = this.project(projectId);
    const primary = this.home(project);
    const vmId = primary?.vmId ?? (await this.addVm(project, progress, await this.plan(project, wish ?? {}), options));
    if (primary?.checkoutPath) options.onCommit?.();
    else await this.setUp(vmId, projectId, progress, options).finally(() => this.settingUpFor.delete(vmId));
    // Its folder, terminals and new automations follow to the VM its rule keeps it on now.
    if (primaryVm(this.project(projectId))?.vmId !== vmId) {
      this.store.setPrimaryVm(projectId, vmId);
      this.emit("changed");
    }
    return vmId;
  }

  /**
   * Gives a project another VM: one its plan shares that has room (see `roomiest`), whichever repositories it already
   * holds, else a new one. Repositories share VMs so a VM's memory and CPUs are not left idle.
   * One with a setup script keeps its VMs to itself (see `mayShare`), as two scripts may want different versions of a tool.
   * When the provider is down or full, the next one gets the project (see `alternatives`). When no new VM can be made at
   * all, or every AWS instance picked is in use, it shares one of the provider's VMs anyway. One that needs VMs of its own
   * (see `ownVm`) never shares: it fails instead. One for a single `thread` is always new.
   */
  private async addVm(project: ProjectRow, progress: (detail: string) => void, plan: Plan, options: PlacementOptions, thread = false): Promise<string> {
    const { signal, onMoved } = options;
    await this.refreshInitFile(project.url);
    signal?.throwIfAborted();
    const init = this.initScript(project.url) ?? undefined;
    const target = plan.targets[0]!;
    const candidates = thread ? [] : this.shareable(project, plan.shares);
    const loads = candidates.map(this.load);
    let vmId = thread ? undefined : this.sharedVm(project, plan.shares);
    // Every machine picked is in use: share the least busy VM rather than ask for one that cannot start.
    const busy = choose(loads, false);
    if (!vmId && busy?.kind === "use" && this.full(target.provider)) vmId = busy.load.vmId;
    if (!vmId) {
      // A plan that was picked has its own next choices.
      const alternatives = plan.picked ? [] : this.alternatives(project.url, target.provider).map((other) => ({ ...other, init, thread }));
      // With a VM or provider to fall back to, a failed create leaves no error card behind.
      const discardOnError = options.discardOnError || loads.length > 0 || alternatives.length > 0;
      try {
        vmId = plan.picked
          ? await this.createFirst(project, plan.targets, progress, { ...options, discardOnError }, { init, thread })
          : await this.createFor(project, { ...target, init, thread }, progress, signal, discardOnError);
      } catch (error) {
        signal?.throwIfAborted();
        if (downOrFull(error)) vmId = await this.addElsewhere(project, progress, alternatives, signal);
        if (vmId) {
          const label = providers[this.store.vm(vmId)!.provider].label;
          onMoved?.(`This thread is on ${label}, as ${providers[target.provider].label} could not create a VM: ${message(error)}`);
        } else {
          // The least loaded VM there is, busy or asleep, rather than none. A spent budget refuses every VM.
          if (busy?.kind !== "use" || error instanceof BudgetReached) throw error;
          vmId = busy.load.vmId;
        }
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
    if (init && this.mayShare(project, vmId)) this.settingUpFor.set(vmId, project.id);
    return vmId;
  }

  /** The VMs the project could share: ones its plan allows that are usable, and not its own already. */
  private shareable(project: ProjectRow, shares: Plan["shares"]) {
    return this.store.vms().filter(
      (vm) =>
        shares(vm) &&
        vm.state !== "gone" &&
        vm.state !== "error" &&
        vm.distrustedAt === null &&
        vm.sandboxId &&
        !this.temporary(vm.id) &&
        !this.reserved(vm.id) &&
        !vm.own?.thread &&
        this.mayHold(project.url, vm) &&
        !project.vms.some((entry) => entry.vmId === vm.id),
    );
  }

  /** The one of those with room that the project joins by choice. */
  private sharedVm(project: ProjectRow, shares: Plan["shares"]) {
    return roomiest(this.shareable(project, shares).filter((vm) => this.mayShare(project, vm.id)).map(this.load))?.vmId;
  }

  private async createFor(project: ProjectRow, target: NewVm, progress: (detail: string) => void, signal: AbortSignal | undefined, discardOnError: boolean) {
    const { existingMachines, label } = providers[target.provider];
    progress(existingMachines ? `Starting one of your ${label} machines` : `Creating a VM on ${label}`);
    // One being created early has no tools of the repository's and any other may join it.
    const early = target.thread || target.init || ownVm(this.settings.get("repoRules"), project.url) ? undefined : this.early.get(`${target.provider}:${target.size}`);
    return early ?? (await this.create({ ...target, url: project.url, signal, discardOnError })).id;
  }

  /** A VM on the first of `alternatives` with one to share or that can create one. Undefined when none can. */
  private async addElsewhere(project: ProjectRow, progress: (detail: string) => void, alternatives: NewVm[], signal?: AbortSignal) {
    for (const target of alternatives) {
      const shared = target.thread ? undefined : this.sharedVm(project, this.exactly(target).shares);
      if (shared) {
        progress(`Using ${this.store.vm(shared)?.name}`);
        return shared;
      }
      if (this.full(target.provider)) continue;
      try {
        return await this.createFor(project, target, progress, signal, true);
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof BudgetReached) throw error;
      }
    }
  }

  /** Whether a project may join a VM by choice: neither it nor a project there has a setup script, or the VM is empty. */
  private mayShare(project: ProjectRow, vmId: string) {
    const reservedFor = this.settingUpFor.get(vmId);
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
    // A thread moving here can build on any branch.
    const path = this.project(projectId).vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (path) await this.wholeClone(vmId, path);
  }

  /**
   * Wakes one of a project's VMs and makes sure it holds the checkout, cloned while T3 starts, and T3 knows the project.
   * For OpenCode it waits only until the VM is prepared, and T3 learns of a new checkout once it answers.
   */
  private async setUp(vmId: string, projectId: string, progress: (detail: string) => void, options: PlacementOptions = {}) {
    const { signal, leaving, detail, forOpenCode } = options;
    signal?.throwIfAborted();
    const project = this.project(projectId);
    const existing = project.vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    let waking: Promise<Backend> | undefined;
    let wake: Wake | undefined;
    if (forOpenCode) {
      if (!this.machineReady(vmId)) progress(this.wakeStep(vmId));
      // A VM just created runs already, and only one that was set up goes to sleep once idle: that is not cut short.
      await this.machine(vmId, detail, this.store.vm(vmId)?.state === "provisioning" ? undefined : leaving);
    } else {
      const step = this.backend(vmId) ? undefined : this.wakeStep(vmId);
      // Register our interest before publishing progress, which can synchronously cancel this wake.
      waking = this.ensureTelling(vmId, detail, signal);
      // Awaited below, unless the clone fails first.
      waking.catch(() => {});
      wake = this.connecting.get(vmId);
      if (step) progress(step);
      await (existing || !wake ? waking : Promise.race([wake.cloneable.promise, waking]));
      signal?.throwIfAborted();
    }
    if (existing) {
      // Cloned for OpenCode before T3 answered, then VM Bridge restarted before telling T3: tell it now.
      if (waking) await this.registered(vmId, project, existing, await waking, options);
      return;
    }
    const release = this.lease(vmId);
    const checkoutPath = this.reserveCheckout(vmId, project);
    signal?.addEventListener("abort", release, { once: true });
    wake?.failed.signal.addEventListener("abort", release, { once: true });
    try {
      const stops = [signal, wake?.failed.signal].filter((stop) => stop !== undefined);
      const stop = stops.length ? AbortSignal.any(stops) : undefined;
      const installing = this.installTools(vmId, project, progress, stop);
      wake?.clones.add(installing);
      await installing;
      progress("Cloning the repository");
      signal?.throwIfAborted();
      const cloning = this.clone(vmId, project, checkoutPath, stop);
      wake?.clones.add(cloning);
      if (await cloning) void this.fetchRest(vmId, checkoutPath, wake);
      signal?.throwIfAborted();
      if (waking) {
        progress("Registering the project with T3");
        const backend = await waking;
        signal?.throwIfAborted();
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
      this.cloning.get(vmId)?.delete(project.url);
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
  private async installTools(vmId: string, project: ProjectRow, progress: (detail: string) => void, signal?: AbortSignal, box = this.boxes.get(vmId)) {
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
   * Makes a worktree on a new `<agent>/<name>` branch in the project's checkout on this awake VM, from origin's `base`
   * when it has that branch, else origin's default branch. Returns the branch it started from.
   */
  async worktree(vmId: string, projectId: string, base: string | null, agent: LaunchKind = "opencode") {
    const checkout = this.project(projectId).vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (!checkout) throw new Error(`VM ${vmId} is not ready.`);
    return this.worktreeOf(vmId, checkout, base, agent);
  }

  /** `worktree`, from a checkout in any folder on the VM. */
  async worktreeOf(vmId: string, checkout: string, base: string | null, agent: LaunchKind = "opencode"): Promise<{ name: string; path: string; branch: string; base: string }> {
    const box = this.boxes.get(vmId);
    if (!box) throw new Error(`VM ${vmId} is not ready.`);
    const name = randomBytes(4).toString("hex");
    const path = worktreePath(checkout, name);
    const branch = `${agent}/${name}`;
    const release = this.lease(vmId);
    try {
      await this.fetchRef(vmId, checkout, `origin/${base ?? "HEAD"}`);
      // Several can be made at once. Of two fetches git fails the one that finds a branch already moved, and again it
      // works. Neither may note in the repository's config what its branch follows, as only one could write there.
      const used = await runProgram(
        box,
        `. ${checkoutRoot}/.vmbridge/env
${makeWorktreeProgram(checkout, name, branch, base)}`,
        "Making a worktree",
      );
      return { name, path, branch, base: used };
    } finally {
      release();
    }
  }

  /** The step a wake shows, such as "Waking vm-3f2a1c on Daytona". */
  wakeStep(vmId: string) {
    const vm = this.store.vm(vmId);
    return `${vm?.state === "sleeping" ? "Waking" : "Starting"} ${vm ? `${vm.name} on ${providers[vm.provider].label}` : "the VM"}`;
  }

  /**
   * Finds a worktree `worktree` made, to open it again, on `vmId` when VM Bridge noted where it is. Otherwise it looks
   * on the project's awake VMs first, then wakes the others in turn. Answers its VM and branch.
   *
   * `ready` is called once the noted VM is ready, to start the agent there meanwhile. When it answers with OpenCode, that
   * says whether the folder is there in one request, where a program on the VM takes several. Its answer has no branch
   * (null). The program still runs, unawaited, to mend the worktree's links after a wake and note its branch.
   */
  async findWorktree(
    projectId: string,
    name: string,
    progress: (detail: string) => void,
    detail?: (text: string) => void,
    vmId?: string,
    ready?: (vmId: string) => Promise<OpenCodeServer> | void,
    leaving?: AbortSignal,
  ): Promise<{ vmId: string; path: string; branch: string | null }> {
    const project = this.project(projectId);
    const entries = project.vms.filter((entry) => {
      const state = this.store.vm(entry.vmId)?.state;
      return entry.checkoutPath && !entry.distrusted && state !== "gone" && state !== "error" && (!vmId || entry.vmId === vmId);
    });
    const awake = entries.filter((entry) => this.machineReady(entry.vmId));
    const asleep = entries.filter((entry) => !this.machineReady(entry.vmId));
    for (const entry of worktreeName.test(name) ? [...awake, ...asleep] : []) {
      if (!this.machineReady(entry.vmId)) progress(vmId ? this.wakeStep(entry.vmId) : `Waking ${this.store.vm(entry.vmId)?.name ?? entry.vmId} to look for it`);
      const box = await this.machine(entry.vmId, detail, leaving);
      const path = worktreePath(entry.checkoutPath!, name);
      const find = () => {
        const release = this.lease(entry.vmId);
        return runProgram(box, findWorktreeProgram(entry.checkoutPath!, name), "Opening the worktree")
          .then((branch) => branch.trim())
          .finally(release);
      };
      const openCode = vmId ? ready?.(entry.vmId) : undefined;
      if (openCode) {
        const there = await openCode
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
   * cannot follow are mended on the way (see `fixWorktreeLinks`). It holds no lease, as a VM is also asked while it is
   * put to sleep.
   */
  async worktreesOn(vmId: string, projectId: string): Promise<{ name: string; branch: string; changedAt: number }[] | null> {
    const box = this.machineReady(vmId) ? this.boxes.get(vmId) : undefined;
    const checkout = this.project(projectId).vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (!box || !checkout) return null;
    const lines = (await runProgram(box, listWorktreesProgram(checkout), "Listing worktrees", 30_000)).split("\n");
    return lines.flatMap((line) => {
      const [name = "", branch = "", changed = ""] = line.split("\t");
      return worktreeName.test(name) && branch ? [{ name, branch, changedAt: Number(changed) * 1000 || Date.now() }] : [];
    });
  }

  /**
   * What agents do in these worktrees on an awake VM, by worktree, with the last prompt sent to those that run in a
   * terminal. OpenCode's and Codex's prompts pass through VM Bridge, which notes them on the way. An agent that could
   * not be asked is left out. Like `worktreeState`, it holds no lease and notes no activity.
   */
  async sessionsOn(vmId: string, projectId: string, worktrees: readonly { name: string; agent: LaunchKind }[]) {
    const sessions = new Map<string, { state: SessionState; prompt?: ProgramSession["prompt"] }>();
    const box = this.machineReady(vmId) ? this.boxes.get(vmId) : undefined;
    const checkout = this.project(projectId).vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (!box || !checkout) return sessions;
    const path = (name: string) => worktreePath(checkout, name);
    const inTerminals = worktrees.flatMap(({ name, agent }) => {
      const program = terminalPrograms.find(({ kind }) => kind === agent);
      return program ? [{ name, program, worktree: path(name) }] : [];
    });
    /** Of an agent whose one server on the VM says which folders it works in. */
    const served = async (agent: LaunchKind, working: () => Promise<Set<string>>) => {
      const made = worktrees.filter((worktree) => worktree.agent === agent);
      if (!made.length) return;
      const folders = await working();
      for (const { name } of made) sessions.set(name, { state: folders.has(path(name)) ? "working" : "waiting" });
    };
    const asked = await Promise.allSettled([
      programSessions(box, inTerminals).then((found) => {
        for (const { name, worktree } of inTerminals) sessions.set(name, found.get(worktree)!);
      }),
      served("codex", () => codexFolders(box)),
      served("opencode", async () => {
        const server = await this.runningOpenCode(vmId);
        const open = server ? await readOpenCodeSessions(server) : [];
        return new Set(open.flatMap(({ directory, workingSince }) => (workingSince ? [directory] : [])));
      }),
    ]);
    for (const result of asked) if (result.status === "rejected") this.failed("read sessions", result.reason, { vmId });
    return sessions;
  }

  /** Which of these worktrees on an awake VM hold work that is nowhere else, or null when the VM did not say. */
  async unsavedOn(vmId: string, projectId: string, worktrees: readonly { name: string; agent: LaunchKind }[]) {
    const box = this.machineReady(vmId) ? this.boxes.get(vmId) : undefined;
    const checkout = this.project(projectId).vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (!box || !checkout) return null;
    if (!worktrees.length) return new Set<string>();
    const names = await runProgram(box, unsavedWorktreesProgram(checkout, worktrees), "Looking for unsaved work", 30_000);
    return new Set(names.split("\n").filter(Boolean));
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
   * null while the VM sleeps. The relay answers only with the VM's own password, or one made for it on a VM that has
   * none yet. A preview is kept for the machine it was made on, which a wake replaces, until a minute before it expires. A
   * page's first load asks for many files at once, and they share one preview.
   */
  async portPreview(vmId: string, port: number): Promise<Preview | null> {
    const vm = this.store.vm(vmId);
    const box = this.machineReady(vmId) ? this.boxes.get(vmId) : undefined;
    if (!vm || !box) return null;
    const driver = this.driver(vm.provider);
    const kept = this.relayPreviews.get(box);
    // A preview made before the provider's key changed may carry a key the provider no longer accepts.
    let preview = kept?.driver === driver ? await kept.preview.catch(() => null) : null;
    let password = kept?.password;
    if (!preview || (preview.expiresAt !== undefined && preview.expiresAt - Date.now() < 60_000)) {
      // Another request may have started a new one while this waited.
      let making = this.relayPreviews.get(box);
      if (!making || making === kept || making.driver !== driver) {
        const own = vm.opencodePassword ?? newToken();
        const made = {
          driver,
          password: own,
          preview: runProgram(box, devRelayProgram(own), "Relaying dev servers", 15_000).then(() =>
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
      password = making.password;
    }
    return { ...preview, headers: { ...preview.headers, [devRelayHeaders.port]: String(port), [devRelayHeaders.password]: vm.opencodePassword ?? password ?? "" } };
  }

  /**
   * Removes a worktree `worktree` made once nothing in it would be lost (see `removeWorktreeProgram`). It stays while an
   * agent works on the VM, which may be in it, while its own agent is open in a terminal, as after the user's terminal
   * closed, and when the VM is asleep, which is not worth waking for. One with a conversation to go back to stays too,
   * unless `old`: `prompted` says whether VM Bridge noted a prompt in it. Answers whether it is gone, and of a kept one
   * the branch it is on and the last prompt in it, when the VM said.
   */
  async removeWorktree(
    vmId: string,
    projectId: string,
    name: string,
    agent: LaunchKind = "opencode",
    { prompted = false, old = false } = {},
  ): Promise<{ removed: boolean; branch?: string; prompt?: string }> {
    const box = this.boxes.get(vmId);
    const checkout = this.project(projectId).vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
    if (!box || !checkout || !worktreeName.test(name)) return { removed: false };
    const release = this.lease(vmId);
    try {
      const path = worktreePath(checkout, name);
      const program = terminalPrograms.find(({ kind }) => kind === agent);
      // OpenCode's and Codex's prompts pass through VM Bridge, which notes them on the way.
      const session = program ? programSessions(box, [{ program, worktree: path }]).then((found) => found.get(path)!) : undefined;
      session?.catch(() => {});
      const kept = async (branch?: string) => ({ removed: false, branch: branch || undefined, prompt: (await session?.catch(() => undefined))?.prompt?.text });
      // One the user left while it was starting still runs commands, which must not count as an agent at work.
      if (program && !(await forgetProgram(box, program, path))) return kept();
      // An agent whose prompts cannot be read fails this, which keeps the worktree.
      if (!old && (prompted || (await session)?.prompt)) {
        return kept((await runProgram(box, findWorktreeProgram(checkout, name), "Reading a worktree's branch", 30_000)).trim());
      }
      if (await agentBusy(box)) return kept();
      const answer = await runProgram(box, removeWorktreeProgram(checkout, name, agent), "Removing a worktree");
      if (answer === "removed") return { removed: true };
      return kept(answer.replace(/^kept ?/, "").trim());
    } finally {
      release();
    }
  }

  /** Clones a repository onto a VM without adding it to the project's VMs, so no thread is placed there. Answers its folder. */
  async cloneAside(vmId: string, url: string, signal?: AbortSignal) {
    const path = `${checkoutRoot}/${repoName(url)}`;
    if (await this.clone(vmId, { url, branch: null }, path, signal)) void this.fetchRest(vmId, path);
    return path;
  }

  /** Whether a checkout still lacks its repository's other branches. */
  partialClone(vmId: string, path: string) {
    return this.partial.has(`${vmId}:${path}`);
  }

  /**
   * Fetches the branches and tags a clone left out, in the background, keeping the VM awake until it is done. One that
   * fails is on record, and tried again by `wholeClone`, or as the VM next connects. Answers whether it worked.
   */
  private fetchRest(vmId: string, path: string, wake?: Wake) {
    const key = `${vmId}:${path}`;
    const box = this.boxes.get(vmId);
    if (!box) return Promise.resolve(false);
    const failed = wake?.failed.signal;
    const release = this.lease(vmId, { touch: false });
    failed?.addEventListener("abort", release, { once: true });
    const fetching = runProgram(box, `. ${root}/env\n${fetchRestProgram(path)}`, "Fetching the other branches", 10 * 60_000, failed)
      .then(
        () => {
          this.partial.delete(key);
          return true;
        },
        (error: unknown) => {
          if (!failed?.aborted) this.failed("fetch other branches", error, { vmId, provider: this.store.vm(vmId)?.provider });
          return false;
        },
      )
      .finally(release);
    this.partial.set(key, fetching);
    wake?.clones.add(fetching);
    return fetching;
  }

  /** Waits until a checkout has every branch of its repository, for what cannot tell which one it needs. */
  async wholeClone(vmId: string, path: string) {
    const rest = this.partial.get(`${vmId}:${path}`);
    if (!rest || (await rest) || (await this.fetchRest(vmId, path))) return;
    throw new Error("Could not fetch the repository's other branches. Try again.");
  }

  /**
   * Makes sure a checkout whose other branches are still on their way has `ref`, the branch, tag or commit a thread
   * starts from, by fetching it first. T3 would start the thread from the default branch without it.
   */
  async fetchRef(vmId: string, path: string, ref: string) {
    const box = this.boxes.get(vmId);
    // What the clone checked out is there.
    if (!box || !this.partialClone(vmId, path) || ref === "HEAD") return;
    const answer = await runProgram(box, `. ${root}/env\n${fetchRefProgram(path, ref)}`, `Fetching ${ref}`, 10 * 60_000);
    if (answer.trim() === "wait") await this.wholeClone(vmId, path);
  }

  /** Clones the project into `path` (see `cloneProgram`), or brings the checkout its snapshot came with up to date. Answers whether its other branches are still to fetch. */
  private async clone(vmId: string, project: Pick<ProjectRow, "url" | "branch">, path: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const box = this.boxes.get(vmId);
    if (!box) throw new Error(`VM ${vmId} is not connected.`);
    const cloning = this.cloning.get(vmId) ?? new Set();
    this.cloning.set(vmId, cloning.add(project.url));
    // Its tokens cover only the repositories it holds, so it needs one that covers this one too.
    await this.writeGitHubTokens(vmId, box);
    const staging = `${root}/clone-${crypto.randomUUID()}`;
    const saved = takeCheckout(githubName(project.url)?.toLowerCase() ?? "", project.url, path, project.branch);
    const command = `set -eu\n. ${root}/env\n${saved}\n${cloneProgram(project.url, path, project.branch, staging)}\n: > ${clonedPath}`;
    try {
      const result = await box.run(command, { timeoutMs: 10 * 60_000, signal });
      signal?.throwIfAborted();
      if (result.ok) {
        const said = result.stdout.split("\n").map((line) => line.trim());
        if (said.includes(outdatedNote)) this.renewSnapshot(vmId, project);
        return said.includes("partial");
      }
      const output = result.stderr.slice(-400);
      if (/not found|could not read|authentication|403|404/i.test(output)) {
        const vm = this.store.vm(vmId);
        if (vm && this.limits(vm)?.github === false) throw new Error("This repository is kept separate, without the GitHub token. If it is private, allow the token for it in Settings.");
        throw new Error("The VM could not read this repository. Check GitHub access in the VM Bridge dashboard.");
      }
      throw new Error(`Cloning failed: ${output}`);
    } catch (error) {
      cloning.delete(project.url);
      // Why it was stopped, rather than how the provider's SDK reports that.
      signal?.throwIfAborted();
      throw error;
    } finally {
      // A provider kill can bypass the shell's EXIT trap. Never remove a published checkout.
      if (signal?.aborted) await box.run(`rm -rf -- ${quote(staging)}`, { timeoutMs: 30_000 }).catch(() => {});
    }
  }

  /**
   * Builds a repository's snapshot again, once a VM made from it found its packages or caches outdated. Only then, so a
   * repository nobody uses costs nothing. A snapshot newer than the VM is not the one it was made from, so it stays.
   */
  private renewSnapshot(vmId: string, project: Pick<ProjectRow, "url">) {
    const vm = this.store.vm(vmId);
    const init = this.initScript(project.url);
    if (!vm || !init || (this.store.base(vm.provider, vm.size, snapshotOwner(init))?.createdAt ?? Infinity) > vm.createdAt) return;
    this.bases.rebuild(vm.provider, vm.size, this.t3Version(), false, init, true);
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
    void this.checkCredentials().catch(() => {});
    void this.checkGitHubApps().catch(() => {});
    // Builds first, so `reap` leaves their VMs alone.
    this.prepareBases();
    void this.prepareRepos().catch(() => {});
    void this.bases.reap().catch(() => {});
    for (const vm of this.store.vms()) this.retireUnfinished(vm.id, vm.provider);
    for (const provider of used) {
      void this.reconcile(provider);
      void this.bases.sweep(provider).catch(() => {});
    }
    for (const vm of this.store.vms()) {
      if (vm.distrustedAt !== null) continue;
      // A VM that failed while awake may still run. Connected, the idle sweep can put it to sleep.
      const awake = ["ready", "busy", "starting"].includes(vm.state) || (vm.state === "error" && mayBeAwake(vm));
      if (awake) void this.ensure(vm.id).catch(() => {});
      else if (vm.state === "sleeping" && mayBeAwake(vm) && !this.reserved(vm.id)) void this.resumeCutShort(vm).catch(() => {});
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

  /** The sign-ins a VM is limited to, when it is of a repository kept separate: its rule's, or once it has none, those it was made with. */
  private limits({ own }: Pick<VmRow, "own">): SeparateRepo | undefined {
    return own?.separate && (this.ruleFor(own.repo)?.separate ?? own.separate);
  }

  private getsCodex(vm: Pick<VmRow, "own">) {
    const agent = this.limits(vm)?.agent ?? "codex";
    return agent === "codex";
  }

  /** VMs of one kind get the same sign-ins and variables. */
  private credentialsKind(vm: Pick<VmRow, "own">) {
    return JSON.stringify([vm.own?.repo ?? null, this.limits(vm) ?? null]);
  }

  /** Looks up what every kind of VM gets now, sleeping ones too, so the dashboard can tell which are behind. */
  private async checkCredentials() {
    const kinds = new Map(this.store.vms().flatMap((vm) => (vm.state === "gone" ? [] : [[this.credentialsKind(vm), vm] as const])));
    for (const vm of kinds.values()) await this.credentials(vm);
  }

  /** What VM Bridge gives every VM of this kind. */
  private async credentials(vm: Pick<VmRow, "own">): Promise<VmCredentials> {
    const limits = this.limits(vm);
    const signIns = await this.agents.vmSecrets();
    const token = this.secrets.get("github.token");
    const account = this.settings.get("github");
    const saved = token && account && limits?.github !== false ? { token, login: account.login, name: account.name ?? account.login, email: account.email } : undefined;
    // One kept separate gets no token for other owners.
    const mine = githubOwners(this.secrets).filter(({ owner }) => !limits || (limits.github !== false && vm.own?.repo.startsWith(`${owner}/`)));
    const owners = mine.map(({ owner, account, token }) => ({
      owner,
      login: account.login,
      name: account.name ?? account.login,
      email: account.email,
      token,
    }));
    const active = this.githubApps.active && limits?.github !== false;
    const env = { ...(limits ? {} : envVars(this.secrets)), ...(vm.own ? repoEnvVars(this.secrets, vm.own.repo) : {}) };
    const credentials: VmCredentials = {
      ...(limits?.agent ? onlyAgent(signIns, limits.agent) : signIns),
      github: active ? this.author(saved ?? owners[0]) : saved,
      ...(owners.length && !active ? { githubOwners: owners } : {}),
      ...(Object.keys(env).length ? { env } : {}),
    };
    const fingerprint = credentialsFingerprint(credentials, this.store.encryption);
    const kind = this.credentialsKind(vm);
    if (fingerprint !== this.latest.get(kind)) {
      this.latest.set(kind, fingerprint);
      this.emit("changed");
    }
    return credentials;
  }

  /** With a GitHub App no token goes into a VM's environment, where it could not be renewed. Commits stay the person's. */
  private author(saved: VmCredentials["github"]): VmCredentials["github"] {
    const app = this.githubApps.author;
    if (saved) return { login: saved.login, name: saved.name, email: saved.email };
    return app && { login: app.name, ...app };
  }

  /** What one VM gets: what every VM gets, and with a GitHub App the tokens for its own repositories. */
  private async credentialsFor(vmId: string): Promise<VmCredentials> {
    const credentials = await this.credentials(this.store.vm(vmId) ?? { own: null });
    return this.githubApps.active ? { ...credentials, githubTokens: await this.githubTokens(vmId) } : credentials;
  }

  private async githubTokens(vmId: string): Promise<OwnerToken[]> {
    const vm = this.store.vm(vmId);
    if (vm && this.limits(vm)?.github === false) return [];
    const held = this.store.projects().filter((project) => project.vms.some((entry) => entry.vmId === vmId));
    const names = [...held.map((project) => project.url), ...(this.cloning.get(vmId) ?? [])].flatMap((url) => githubName(url) ?? []);
    const { tokens, missing, error } = await this.githubApps.vmTokens(vmId, [...new Set(names)]);
    const operation = "renew GitHub App tokens";
    if (error && !this.githubFailed.has(vmId)) {
      this.githubFailed.add(vmId);
      this.failed(operation, error, { vmId });
    } else if (!error && this.githubFailed.delete(vmId)) this.traffic.record({ kind: "provider", operation, vmId, status: "ok" });
    // A saved token goes only to a VM with a repository no app reaches. One for that owner comes first, as Git takes the
    // first that fits and an app on the same owner does not reach that repository.
    const saved = this.savedTokens();
    const needed = new Set(missing.map((name) => saved.find(({ owner }) => owner === "*" || owner === name.split("/")[0]!.toLowerCase())));
    const given = saved.filter((token) => needed.has(token));
    return [...given.filter(({ owner }) => owner !== "*"), ...tokens, ...given.filter(({ owner }) => owner === "*")];
  }

  /** The GitHub tokens the user saved: those for one owner, then the one for all others (`*`). */
  private savedTokens(): OwnerToken[] {
    const token = this.secrets.get("github.token");
    return [...githubOwners(this.secrets).map(({ owner, token }) => ({ owner, token, saved: true as const })), ...(token ? [{ owner: "*", token, saved: true as const }] : [])];
  }

  /** A token for VM Bridge's own look at a repository on GitHub: an app's reads what it reaches, the saved ones the rest. */
  async githubToken(repository: string) {
    return (await this.githubApps.readToken(repository).catch(() => undefined)) ?? githubTokenFor(this.secrets, repository);
  }

  /** `owner/name` of the GitHub repositories VM Bridge holds. */
  githubRepositories() {
    return [...new Set(this.store.projects().flatMap((project) => githubName(project.url) ?? []))];
  }

  /** Looks up on GitHub what the user's apps reach now. */
  async checkGitHubApps() {
    await this.githubApps.check(this.githubRepositories());
    this.emit("changed");
  }

  private async writeGitHubTokens(vmId: string, box: Box) {
    if (!this.githubApps.active) return;
    const credentials = await this.credentialsFor(vmId);
    const written = JSON.stringify(credentials.githubTokens);
    if (!credentials.githubTokens || this.githubWritten.get(box) === written) return;
    this.noteGiven(vmId, credentials);
    await writeGitHubTokens(box, credentials.githubTokens);
    this.githubWritten.set(box, written);
  }

  /** Gives awake VMs new GitHub App tokens before theirs run out, and when what an app reaches changed. Restarts nothing. */
  async renewGitHubTokens() {
    if (!this.githubApps.active) return;
    await Promise.all(
      [...this.prepared].map((vmId) =>
        this.exclusive(vmId, async () => {
          const box = this.prepared.has(vmId) ? this.boxes.get(vmId) : undefined;
          if (box) await this.writeGitHubTokens(vmId, box);
        }).catch((error: unknown) => this.failed("renew GitHub App tokens", error, { vmId })),
      ),
    );
  }

  /**
   * Refreshes the Codex sign-in when it is due, and gives it to every awake VM that does not have the current one: after
   * a refresh here or as another VM woke, or when the last write failed. VMs cannot refresh it themselves.
   */
  async syncCodexAuth() {
    const { codexAuthJson } = await this.agents.vmSecrets();
    if (!codexAuthJson) return;
    await Promise.all(
      [...this.boxes].map(async ([vmId, box]) => {
        // One still being prepared gets it there, once VM Bridge has looked at the file it holds.
        const vm = this.store.vm(vmId);
        if (!vm || !this.getsCodex(vm) || !this.prepared.has(vmId) || this.codexGiven.get(box) === codexAuthJson) return;
        try {
          await writeCodexAuth(box, codexAuthJson);
          this.codexGiven.set(box, codexAuthJson);
        } catch (error) {
          this.failed("write Codex sign-in", error, { vmId });
        }
      }),
    );
  }

  close() {
    this.closed = true;
    for (const backend of this.backends.values()) backend.close();
    this.backends.clear();
  }
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
