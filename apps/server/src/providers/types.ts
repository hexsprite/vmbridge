import { SandboxError, type Preview, type SandboxBase } from "@opencoredev/sandbox-sdk";
import type { Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import type { ProviderFeatures, ProviderField, ProviderId, SelectOption, SpotCapacity, VmShape, VmSize } from "@vmbridge/contracts";

/** The provider-neutral sandbox handle: commands, files, background processes, previews. */
export type Box = SandboxBase<unknown>;

export type ProviderState = "running" | "paused" | "stopped";

/**
 * Mark `noCapacity` errors, and which kind each is. Hints, because the sandbox SDK rebuilds errors that pass through
 * it as plain `SandboxError`s, keeping only their message, code and hint.
 */
const noCapacityHint = "VM Bridge keeps trying and tells you when it is up.";
const takenBackHint = "VM Bridge connects to it once it starts again, and tells you when it is up.";

/**
 * The provider has no machine for the VM right now, but should later: AWS with no spot capacity to start it, Cubicle
 * with no host that has room, or `takenBack`, a spot instance AWS stopped to take its capacity back, which only AWS can start again. The fleet keeps
 * trying (see `Fleet.retryWaiting`) instead of giving up on the VM.
 */
export const noCapacity = (message: string, provider: string, sandboxId?: string, takenBack = false) =>
  new SandboxError(message, { code: "unavailable", provider, sandboxId, retryable: true, hint: takenBack ? takenBackHint : noCapacityHint });

export const isNoCapacity = (error: unknown): error is SandboxError =>
  error instanceof SandboxError && (error.hint === noCapacityHint || error.hint === takenBackHint);

/** A `noCapacity` error for a machine the provider took back. */
export const isTakenBack = (error: unknown) => error instanceof SandboxError && error.hint === takenBackHint;

/**
 * What the user can do about a failure of each kind. A provider's 429 can mean too many VMs or too many requests, and
 * its 503 no room or an outage, so these say "may".
 */
const advice: Partial<Record<SandboxError["code"], (label: string) => string>> = {
  auth: (label) => `Check your ${label} key in Accounts.`,
  quota: (label) => `Your ${label} plan may be at its limit. Delete a VM you no longer need or upgrade the plan, then try again.`,
  unavailable: (label) => `${label} may be full or down. Try again in a few minutes.`,
};
/** Messages VM Bridge worded itself already end with what to do. */
const advises = /\b(?:Accounts|Delete|Pick|Try|upgrade|free again|https:)/;

/** Why a provider could not create or wake a VM, for the dashboard, with what to do about it when that is known. */
export function failureText(error: unknown, label: string) {
  const text = error instanceof Error ? error.message : String(error);
  const next = error instanceof SandboxError && !advises.test(text) ? advice[error.code]?.(label) : undefined;
  return next ? `${text} ${next}` : text;
}

/** Every address, as providers name it in the rule that blocks what an allow list leaves out. */
export const everywhere = "0.0.0.0/0";

export interface CreateVm {
  /** Stop before starting another attempt. A submitted create must return its handle for cleanup. */
  signal?: AbortSignal;
  /** VM Bridge's own VM ID, used as the provider key so a retried create finds the same sandbox. */
  key: string;
  size: VmShape;
  labels: Record<string, string>;
  /** Ports VM Bridge needs reachable: T3's and OpenCode's. */
  ports: number[];
  /** The only hosts the VM may reach. Only for providers with `limitsInternet`: others would leave it open. */
  hosts?: string[];
  /** For a router (ComputeSDK), the provider behind it to use, one of `Market.providers`. Absent: the router picks. */
  at?: string;
  /** What runs first works in the home folder, as a repository's setup script does, so that has to be ready too. */
  usesHome?: boolean;
}

/** What a router (ComputeSDK) can offer a new VM now. */
export interface Market {
  /** The providers behind it that its settings allow, with their prices in US dollars an hour. */
  providers: { id: string; name: string; hourly: Partial<Record<VmSize, number>> }[];
  /** Its newest build test, in seconds, as `buildSeconds` in benchmarks.ts. */
  builds: Record<string, number | null>;
}

export interface SleepResult {
  /** Set when sleeping replaced the sandbox with a checkpoint (the sandbox itself is gone). */
  checkpoint?: string;
}

export interface WakeVm extends CreateVm {
  sandboxId: string;
  checkpoint: string | null;
}

/** The machine a VM runs on, for providers that price each VM (AWS, Vast.ai) or some of them (Agent37). */
export interface MachineInfo {
  /** The machine's own name, such as an EC2 instance's Name tag. Null: it has none, and the VM keeps its name. */
  name: string | null;
  /** Such as "t3.large, spot". Null: an ordinary one, shown by its size. */
  machine: string | null;
  /** USD per hour awake. Null when the price could not be read, or is the published one. */
  runningHourly: number | null;
  /** USD per hour asleep, for the disk kept. */
  asleepHourly: number | null;
  /** For spot machines, the provider's spot capacity for it. Null for others, or when it could not be read. */
  spotCapacity: SpotCapacity | null;
}

export interface Driver {
  /** Expose a bridge-side peer relay on the VM's loopback interface over SSH. */
  reverse?(id: string, remote: number, local: number): Promise<() => void>;
  readonly id: ProviderId;
  /** The sandbox SDK's provider under this driver, which `scripts/live.ts --checks` runs the SDK's own checks on. */
  readonly sdk?: Provider;
  /** Throws a readable error when the credentials are missing or rejected. */
  verify(): Promise<void>;
  /** Choices for a `select` field, such as Boat environments. */
  options(field: string): Promise<SelectOption[]>;
  /** For a router: what new VMs can choose from. */
  market?(): Promise<Market>;
  /** Whether a VM it puts to sleep now can wake at another size. Absent: a VM keeps its size. */
  resizes?(): boolean;
  /** With `from`, starts from a base snapshot `snapshot` made, which fixes the machine size. */
  create(input: CreateVm, from?: string): Promise<Box>;
  /** Saves a VM's disk as a base snapshot new VMs can start from. Absent when the provider cannot. */
  snapshot?(box: Box): Promise<string>;
  connect(sandboxId: string): Promise<Box>;
  /**
   * Every sandbox carrying `labels`, with the key and labels it was created with. Providers that cannot read a sleeping
   * sandbox's labels without waking it (boxd) leave sleeping ones out.
   */
  list(labels: Record<string, string>): Promise<SandboxInfo[]>;
  /** Provider state of every sandbox carrying `labels`. Absent IDs no longer exist. */
  states(labels: Record<string, string>): Promise<Map<string, ProviderState>>;
  /**
   * Puts an awake VM to sleep. A driver that then takes a while to delete the sandbox tells `saved` its checkpoint first,
   * so that the files are not lost if VM Bridge stops meanwhile. One whose checkpoint takes a while to save tells
   * `saving` its ID as the save starts, and leaves deleting one that fails to the caller.
   */
  sleep(box: Box, saved?: (checkpoint: string) => void, saving?: (checkpoint: string) => void): Promise<SleepResult>;
  /** Wakes a sleeping VM. The returned box can have a new ID when the provider restores from a checkpoint. */
  wake(vm: WakeVm): Promise<Box>;
  /** Extends provider-side auto-stop timers while agents work. */
  keepAlive(box: Box): Promise<void>;
  /**
   * Whether the provider soon deletes this awake VM for having run as long as it may, and nothing can extend that. Putting
   * it to sleep and waking it gives it a new machine with a new limit. Absent: VMs run as long as they like.
   */
  ending?(box: Box): Promise<boolean>;
  /**
   * Whether programs may still run after a wake from this checkpoint, or from none, where that depends on how the VM
   * went to sleep (ComputeSDK). Absent: the definition's `features.keepsMemory`.
   */
  keepsMemory?(checkpoint: string | null): boolean;
  destroy(sandboxId: string): Promise<void>;
  /** Deletes a checkpoint `sleep` made, or a base snapshot `snapshot` made, once nothing needs it. One already gone is fine. */
  deleteCheckpoint(checkpoint: string): Promise<void>;
  /**
   * A preview of a port other than T3's. Absent: `box.preview(port)`, which suits providers that give each port its own
   * preview. boxd's preview points the machine's one default route at the port, which would take it from T3.
   */
  preview?(box: Box, port: number): Promise<Preview>;
  /** The only hosts the provider lets a VM reach, as it says now. Null: any. Present when the provider `limitsInternet`. */
  reachableHosts?(sandboxId: string): Promise<string[] | null>;
  /** This VM's own machine and prices. Absent: the provider's published prices by size (pricing.ts). */
  machine?(sandboxId: string): Promise<MachineInfo>;
  /**
   * The sandboxes among `sandboxIds` the provider is about to take back, such as spot instances AWS marked for stopping,
   * which it does two minutes ahead. Absent: the provider never does.
   */
  reclaiming?(sandboxIds: string[]): Promise<Set<string>>;
}

/** A size of `vcpus` and `memoryGb`, with its usual ID and label. */
export function shape(vcpus: number, memoryGb: number, more: Omit<Partial<VmShape>, "vcpus" | "memoryGb"> = {}): VmShape {
  return { id: `${vcpus}x${memoryGb}`, label: `${vcpus} vCPU, ${memoryGb} GB`, vcpus, memoryGb, ...more };
}

/** A size's entry in a provider's own table, such as its machine type, from which the provider also lists its sizes. */
export function bySize<T extends { size: VmShape }>(entries: T[], size: VmShape): T {
  const entry = entries.find((candidate) => candidate.size.id === size.id);
  if (!entry) throw new Error(`There is no ${size.label} machine on this provider.`);
  return entry;
}

/** Where a provider starts new VMs. Its key is what `Admin` watches to build base snapshots again (see `Bases.move`). */
export const regionField = (options: SelectOption[], prices = ""): ProviderField => ({
  key: "region",
  label: "Region",
  kind: "select",
  required: false,
  options,
  help: `For new VMs. VMs you already have stay where they are.${prices}`,
});

export interface ProviderDefinition {
  id: ProviderId;
  label: string;
  website: string;
  fields: ProviderField[];
  features: ProviderFeatures;
  /**
   * The machines it offers, smallest first. IDs are stored with each VM and base snapshot, so one leaves this list
   * only with a migration that moves them to another.
   */
  sizes: VmShape[];
  /** The size new VMs get unless a setting or repository rule picks one: the closest to 2 vCPU and 8 GB. */
  defaultSize: VmSize;
  /**
   * Minutes its VMs sit idle before they sleep, unless Settings has a number for it. Set where a wake is slow and time
   * awake cheap. Missing: 5.
   */
  idleMinutes?: number;
  /**
   * Its VMs run on machines the user already has (AWS, SSH): a new VM starts one instead of creating it, and deleting the
   * VM frees the machine instead of deleting it. Sizes mean nothing, so none is asked for.
   */
  existingMachines?: boolean;
  /**
   * With `existingMachines`: the user has the machine for more than its VM (SSH). Sleep leaves it on, so one that runs
   * says nothing about its VM being awake, and VM Bridge keeps to its own folder there.
   */
  staysOn?: boolean;
  /** With `existingMachines`: how many VMs its settings allow at once, one for each machine picked. */
  machineCount?(values: Record<string, string>): number;
  /** The address of a VM's own page at the provider, from its ID and the provider's options. Absent: not known. */
  page?(sandboxId: string, options: Record<string, string>): string;
  /** Hidden in Accounts unless enabled when VM Bridge starts (see `providerEnabled`) or already added. */
  experimental?: boolean;
  /** It can be connected by signing in, instead of its key field (Boat, see boat-sign-in.ts). */
  signIn?: boolean;
  open(config: ProviderConfig): Driver;
}

export interface ProviderConfig {
  /** Field values by key: secrets and plain options together. */
  values: Record<string, string>;
  /** The provider's sign-in, connected or not. While connected, the provider uses it instead of its key field. */
  signIn?: SignIn;
  /** The saved values now, for VMs still open on this driver after they changed (Boat reads its key per request). */
  latest?: () => Record<string, string>;
}

/** A sign-in that can be connected and disconnected while drivers and their VMs stay open. */
export interface SignIn extends Credentials {
  connected(): boolean;
}

/** Bearer credentials that may change while a driver is open, such as OAuth tokens. */
export interface Credentials {
  /** The token for the next request. */
  token(): Promise<string>;
  /** Gets a new token after the provider refused the current one. */
  refresh(): Promise<void>;
  /** Values errors must never show. */
  secretValues(): string[];
}

export function required(config: ProviderConfig, key: string, label: string): string {
  const value = config.values[key];
  if (!value) throw new Error(`${label} is not set.`);
  return value;
}
