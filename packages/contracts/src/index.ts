// Types shared by the VM Bridge server and its web dashboard. The admin API returns these shapes.
export { portableClaudeSettings } from "./claude-settings.ts";
export { portableDroidSettings } from "./droid-settings.ts";
export { portableGrokSettings } from "./grok-settings.ts";
export { portablePiSettings, themesNamed } from "./pi-settings.ts";
export { isCtrl, notTyped } from "./terminal-keys.ts";

export const providerIds = ["agent37", "aws", "boat", "boxd", "computesdk", "cubicle", "daytona", "docker", "e2b", "freestyle", "instabox", "microsandbox", "railway", "ssh", "superserve", "vast", "bead"] as const;
export type ProviderId = (typeof providerIds)[number];

/** A provider's ID in usage history, which outlives support for it: it can be one no longer in `providerIds`. */
export type PastProviderId = string;

/** One of a provider's sizes (see `VmShape`), such as "4x16". Each provider lists its own. */
export type VmSize = string;

/** A machine size a provider offers. */
export interface VmShape {
  /** vCPUs x GB of memory, such as "4x16". */
  id: VmSize;
  /** Such as "4 vCPU, 16 GB". */
  label: string;
  vcpus: number;
  memoryGb: number;
  /** Its disk, where VM Bridge asks for one (Agent37, Vast.ai) or the provider bills it by size (Daytona). */
  diskGb?: number;
}

export const machineNameMaxLength = 40;
export const vmNameMaxLength = 60;

/** How long the dashboard offers to undo removing an environment variable. */
export const envUndoMs = 10_000;

/** T3's agent feedback modes: whether agents may show a card offering to send a report to the T3 team. */
export const agentFeedbackModes = ["off", "on-request", "auto"] as const;
export type AgentFeedbackMode = (typeof agentFeedbackModes)[number];

export interface ProviderField {
  key: string;
  label: string;
  kind: "secret" | "text" | "select";
  required: boolean;
  help?: string;
  placeholder?: string;
  /** A `select` field's fixed choices, shown without loading them from the provider. The first is the default. */
  options?: SelectOption[];
  /** A `select` field that takes several choices, saved comma separated. */
  multiple?: boolean;
  /** Used only without a sign-in: hidden and ignored while the provider's account is connected. */
  keyOnly?: boolean;
  /** Fine without a look, so the dashboard keeps it behind a button. */
  advanced?: boolean;
  /** With `multiple`: the choice shown for picking none. */
  noneLabel?: string;
}

/** What releasing a VM on a machine the user already has does to it. The dashboard and `vb rm` ask with these words. */
export function releaseWarning(provider: ProviderId, several = false) {
  if (provider === "ssh") {
    return several
      ? "VM Bridge removes /workspace/.vmbridge from the machines: T3, OpenCode, sign-ins and these VMs' threads, with any work in their worktrees that is not pushed. The machines stay on and keep everything else, such as the repositories in /workspace."
      : "VM Bridge removes /workspace/.vmbridge from the machine: T3, OpenCode, sign-ins and this VM's threads, with any work in their worktrees that is not pushed. The machine stays on and keeps everything else, such as the repositories in /workspace.";
  }
  return several
    ? "VM Bridge stops the instances and frees them for other VMs. Their disks are kept, but their T3 threads are cleared when a VM uses them again."
    : "VM Bridge stops the instance and frees it for another VM. Its disk is kept, but its T3 threads are cleared when a VM uses it again.";
}

/** How a provider keeps a VM between bursts of work. */
export type SleepMode = "pause" | "stop" | "checkpoint";

export interface ProviderFeatures {
  sleep: SleepMode;
  /** The whole VM disk survives sleep, not only repositories, the home folder and agent sessions. */
  keepsDisk: boolean;
  /** Memory and running processes survive sleep. */
  keepsMemory: boolean;
  /** It can limit which hosts a VM reaches, and says which it does, so VM Bridge can check. */
  limitsInternet?: boolean;
}

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  website: string;
  fields: ProviderField[];
  features: ProviderFeatures;
  /** Smallest first. */
  sizes: PricedSize[];
  /** What `runningHourly` says: the price, the most it could be where only what is used is billed, or the cheapest offer (Vast.ai). */
  priceIs: "exact" | "most" | "least";
  /** A sleeping VM is billed for its disk alone, as `VmCost.diskOnly`. */
  asleepDiskOnly: boolean;
  /** The size new VMs get when no setting or rule picks one. */
  defaultSize: VmSize;
  /** Minutes its VMs sit idle before they sleep when Settings has no number for it. */
  defaultIdleMinutes: number;
  /** Non-secret field values. Secret fields report only whether they are set. */
  values: Record<string, string>;
  secretsSet: string[];
  configured: boolean;
  /** Added in Accounts, so VM Bridge can create VMs on it. */
  added: boolean;
  /** New VMs go here unless a repository rule picks another provider. */
  isDefault: boolean;
  setup: ProviderSetup;
  /** Its VMs run on machines the user already has (AWS, SSH), so new VMs take no size. */
  existingMachines: boolean;
  /** The latest background failure on this provider not since put right, such as a VM or snapshot it could not delete. */
  problem: string | null;
  /** Present for providers VM Bridge can connect to by signing in (Boat), instead of pasting a key. */
  signIn: ProviderSignIn | null;
}

/** A size with its published prices per hour in US dollars (see `SizePrice`). */
export type PricedSize = VmShape & Omit<SizePrice, "size">;

/** A provider as Accounts lists it, with how it has done lately. */
export interface ProviderListing extends ProviderInfo {
  /** How long a wake usually takes, until T3 answers. Null: never measured. */
  wake: {
    ms: number;
    /** From this VM Bridge's own latest wakes, rather than VM Bridge's test runs. */
    own: boolean;
  } | null;
  /** VMs it failed to create, wake or put to sleep in the last 7 days. */
  failures: number;
}

/**
 * How a Boat connect ended, sent back to the dashboard as `?boat=`. Only these words, never free text, so a link
 * someone else made cannot show its own message in the dashboard.
 */
export const boatOutcomes = {
  connected: "Boat connected.",
  invalid: "This Boat sign-in link is not for this VM Bridge. Connect again.",
  expired: "The Boat sign-in took too long. Connect again.",
  denied: "Boat access was not allowed.",
  refused: "Boat did not accept the sign-in. Connect again.",
  "not-added": "Boat is connected, but could not be added. Add it below.",
  failed: "The Boat sign-in failed. Connect again.",
} as const;
export type BoatOutcome = keyof typeof boatOutcomes;

export interface ProviderSignIn {
  connected: boolean;
  /** The connected account's email or login, when the provider said. */
  account: string | null;
}

/**
 * The base snapshot new VMs on a provider start from, at the size they get by default. While the first one builds,
 * no VM is created there. After a failure, VMs there start the slower way without one.
 */
export type ProviderSetup =
  | { state: "unsupported" }
  | { state: "none" }
  | { state: "building"; startedAt: number }
  /** `updatingSince`: a newer snapshot builds; new VMs start from this one until it is done. */
  | { state: "ready"; updatingSince: number | null }
  | { state: "failed"; reason: string };

/** Where new threads of one GitHub repository go. Null fields fall back to the defaults. */
export interface RepoRule {
  /** `owner/name` */
  repo: string;
  provider: ProviderId | null;
  size: VmSize | null;
  /** Installs the repository's tools on its VMs, instead of the `vb-init.sh` it may hold. Missing: that file, if any. */
  setupScript?: string;
  /** Its new threads get VMs of its own, which no other repository joins. Missing: it shares VMs. */
  separate?: SeparateRepo;
  /**
   * Names of the variables only its VMs get, over those of every VM. It has VMs of its own while it has any, as everything
   * on a VM starts with the same ones. Set through `/repo-env`: the values never leave VM Bridge's server.
   */
  env?: string[];
  /**
   * Each new thread gets a new VM, which VM Bridge deletes once the thread is archived and nothing on it would be lost.
   * Missing: threads share VMs.
   */
  vmPerThread?: true;
  /** Its VMs reach only `allowedHosts` and these, on providers that can limit it. Missing: every host. */
  limitInternet?: { hosts: string[] };
}

/**
 * What a VM with limited internet access always reaches: what VM Bridge's setup and T3 download, GitHub, npm, PyPI and
 * system packages, and the agents' own services. `*.` stands for any subdomain.
 */
export const allowedHosts = [
  "github.com",
  "*.github.com",
  "*.githubusercontent.com",
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "nodejs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "deb.debian.org",
  "security.debian.org",
  "archive.ubuntu.com",
  "security.ubuntu.com",
  "ports.ubuntu.com",
  "claude.ai",
  "*.claude.ai",
  "*.claude.com",
  "*.anthropic.com",
  "chatgpt.com",
  "*.chatgpt.com",
  "*.openai.com",
  "opencode.ai",
  "*.opencode.ai",
  "models.dev",
];

/** A host name, or `*.` and one for its subdomains. */
export const hostPattern = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The sign-ins the VMs of a repository kept separate get. They never get the environment variables of every VM. */
export interface SeparateRepo {
  /** VM Bridge's GitHub token. */
  github: boolean;
  /** The one agent whose sign-in they get. Null: every agent's. */
  agent: AgentKind | null;
}

/** A repository with a setup script, which gets VMs of its own. */
export interface RepoSetup {
  /** `owner/name` */
  repo: string;
  /** `file`: the `vb-init.sh` on the repository's default branch. */
  source: "dashboard" | "file";
  /** The snapshot its new VMs start from, with its tools installed. Without one the script runs on each new VM. */
  snapshot: ProviderSetup;
}

export interface SelectOption {
  value: string;
  label: string;
  detail?: string;
  /** Set on AWS's instance picker, which shows each choice as a card. */
  instance?: AwsInstanceChoice;
}

/** An EC2 instance VM Bridge may be given, as the AWS instance picker shows it. Null: unknown. */
export interface AwsInstanceChoice {
  name: string | null;
  type: string;
  vcpus: number | null;
  memoryGib: number | null;
  /** Such as "x86_64" or "arm64". */
  arch: string | null;
  /** EC2's state: pending, running, stopping or stopped. */
  state: string;
  zone: string;
  publicIp: string | null;
  privateIp: string | null;
  ipv6: string | null;
  /** All its attached disks together. */
  diskGib: number | null;
  /** The on-demand price per hour. Null for spot instances, whose price moves. */
  hourly: number | null;
  spot: boolean;
  /** A VM Bridge VM holds it. */
  inUse: boolean;
  /** When it last started, while it runs. */
  runningSince: number | null;
  /** Why VM Bridge would not work well with it, such as a spot instance AWS cannot stop. */
  warning: string | null;
  /** For spot instances: how AWS rates its spot capacity for the instance's type. Null when it could not be read. */
  capacity: SpotCapacity | null;
}

/**
 * AWS's spot placement scores, 1 to 10, for one instance type in the instance's zone and in the region's best zone.
 * AWS scores a single type low everywhere, so only the comparison between zones means much.
 */
export interface SpotCapacity {
  zone: string;
  score: number;
  best: { zone: string; score: number };
}

/** How likely the provider is to take a spot VM back, from what VM Bridge saw of it and AWS's spot capacity. */
export interface SpotRisk {
  level: "low" | "medium" | "high";
  /** Plain sentences, most telling first. Empty when nothing points to a risk. */
  reasons: string[];
}

/**
 * `worker`: the address a Cloudflare Workers deploy is reached on, its workers.dev name or a custom domain. `public`:
 * the address a proxy in front of VM Bridge serves it on, such as Railway's domain, from `VMBRIDGE_PUBLIC_URL`.
 */
export type AddressKind = "public" | "local" | "lan" | "tailscale" | "tailscale-dns" | "tailscale-https" | "cloudflare" | "worker";

export interface Address {
  kind: AddressKind;
  label: string;
  url: string;
}

/**
 * quick: a random trycloudflare.com address that changes on every start. named: the user's hostname on a tunnel
 * VM Bridge creates with their logged-in cloudflared. token: a tunnel made in the Cloudflare dashboard.
 */
export type TunnelMode = "quick" | "named" | "token";

export interface CloudflareInfo {
  installed: boolean;
  /** cloudflared on this machine is logged in to a Cloudflare account, so VM Bridge can make a named tunnel. */
  loggedIn: boolean;
  enabled: boolean;
  hostname: string | null;
  hasToken: boolean;
  mode: TunnelMode;
  state: "off" | "starting" | "running" | "failed";
  /** The public address, once the tunnel is running and it works. */
  url: string | null;
  error: string | null;
  /** The loopback port cloudflared forwards to. A token tunnel's hostname must point at it. */
  port: number | null;
}

/** VM Bridge running with Bun on the user's machine. */
export interface NetworkInfo {
  platform: "bun";
  port: number;
  /** Whether VM Bridge answers on the local network. `fixed`: set by --host, so the switch cannot change it. */
  localNetwork: { enabled: boolean; fixed: boolean };
  addresses: Address[];
  tailscale: {
    installed: boolean;
    running: boolean;
    dnsName: string | null;
    httpsUrl: string | null;
    httpsChange: TailscaleHttpsChange;
  };
  cloudflare: CloudflareInfo;
}

/**
 * Turning Tailscale HTTPS on or off. It goes on in VM Bridge whether or not the dashboard stays open, so a reload
 * shows it too.
 */
export interface TailscaleHttpsChange {
  /** What HTTPS is being turned to, while that is under way. */
  turning: "on" | "off" | null;
  /** The Tailscale page that asks the user to allow HTTPS for this machine, while Tailscale waits for that. */
  approveUrl: string | null;
  /** Why the last change failed. */
  error: string | null;
}

/** VM Bridge deployed to Cloudflare Workers: one HTTPS address, and no local network, Tailscale or tunnel. */
export interface WorkerNetworkInfo {
  platform: "workers";
  addresses: Address[];
}

export type BridgeNetworkInfo = NetworkInfo | WorkerNetworkInfo;

/** A step a T3 client takes to connect: the CORS preflight, the environment read, and the RPC WebSocket. */
export type ConnectionStep = "preflight" | "environment" | "socket";

/** One address tested the way a T3 client connects to it. A step passes when it has no problems. */
export interface AddressTest {
  url: string;
  steps: { step: ConnectionStep; problems: string[] }[];
}

/**
 * What a paired device may do: everything, only look, or only the `vb` commands on VMs. `projects` are the IDs of the
 * ones it is limited to, or null for all.
 */
export interface DeviceAccess {
  level: "full" | "view" | "vms";
  projects: string[] | null;
}

export interface PairingLink {
  manageLinks: boolean;
  access: DeviceAccess;
  id: string;
  name: string;
  createdAt: number;
  expiresAt: number;
  redeemedAt: number | null;
}

/** A device paired with VM Bridge through a pairing link. */
export interface ClientInfo {
  manageLinks: boolean;
  access: DeviceAccess;
  id: string;
  name: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number | null;
  /** The last time its RPC WebSocket was open, to the minute. Null when it never connected. */
  lastConnectedAt: number | null;
  connected: boolean;
}

export type VmState = "provisioning" | "starting" | "ready" | "busy" | "sleeping" | "error" | "gone";

/**
 * How far moving a VM to another provider is. Up to `waiting` the VM is in use as before. From `switching` on it runs on
 * its new machine. `failed` and `done` stay, with a note, until dismissed.
 */
export type MoveStep = "preparing" | "waiting" | "stopping" | "copying" | "checking" | "switching" | "failed" | "done";

export interface VmMove {
  provider: ProviderId;
  providerLabel: string;
  step: MoveStep;
  /** Bytes read so far of those to copy, while copying. */
  copied: { bytes: number; total: number } | null;
  /** Why it failed, or what is left to do after it. */
  note: string | null;
}

/** The agent running a session: the name T3 shows, and which logo it has, when VM Bridge knows it. */
export interface SessionAgent {
  kind: AgentKind | null;
  name: string;
}

export interface VmSession {
  threadId: string;
  title: string;
  projectId: string | null;
  /** The model's name as its agent lists it, such as "Claude Opus 5.5", or one made from its ID when no agent does. */
  model: string | null;
  agent: SessionAgent | null;
  activity: SessionActivity;
  updatedAt: string | null;
  /** The pull request from the thread's branch, when it has one and VM Bridge has a GitHub token. */
  pullRequest: PullRequest | null;
}

/**
 * What a session is doing, as T3's sidebar tells it: its turn running or `starting`, stopped on an `approval` or the
 * user's `input`, `waiting` on other work, `failed`, `done`, or `idle` before any turn or after one was stopped.
 */
export type SessionState = "working" | "starting" | "approval" | "input" | "waiting" | "failed" | "done" | "idle";

export interface SessionActivity {
  state: SessionState;
  /** Ms since the epoch: when the running turn started, it asked the user, or the last turn finished. Null when unknown. */
  since: number | null;
}

/** A session in the OpenCode server a VM runs for `vb opencode` and other OpenCode clients. */
export interface VmOpenCodeSession {
  id: string;
  title: string;
  projectId: string;
  repository: string;
  /** The branch its worktree is on, when VM Bridge knows one worth showing. */
  branch: string | null;
  /** The provider's ID, which names its models.dev logo, and its name, as OpenCode's catalog has them. */
  provider: { id: string; name: string } | null;
  /** The model's name as OpenCode's catalog has it, when the session has a model. */
  model: string | null;
  activity: SessionActivity;
  /** Ms since the epoch. */
  updatedAt: number;
  /** The pull request from its branch, when it has one and VM Bridge has a GitHub token. */
  pullRequest: PullRequest | null;
}

/** Used and total, in bytes. */
export interface Usage {
  used: number;
  total: number;
}

/** A folder on a VM, with everything in it. */
export interface VmFolder {
  path: string;
  bytes: number;
}

/** One reading of an awake VM's resources. A part the VM could not report is null. */
export interface VmStats {
  /** When VM Bridge took the reading. */
  at: number;
  /** The VM's own memory, or its container's limit when it has one. */
  memory: Usage | null;
  /** Share of the last 10 s some task waited on memory (PSI `some avg10`), 0 to 100. Null without PSI. */
  memoryPressure: number | null;
  /** CPU use over one second as a share of all cores, 0 to 1. */
  cpu: { usage: number; cores: number } | null;
  /** The filesystem holding /workspace. */
  disk: Usage | null;
  /** Memory is nearly full or tasks often wait on it. */
  highMemory: boolean;
  /** NVIDIA GPUs, read with nvidia-smi. Empty on a VM without one. */
  gpus: GpuStats[];
}

/** One GPU. A value the GPU does not report is null. */
export interface GpuStats {
  name: string;
  /** Share of the last sample period a kernel ran on the GPU, 0 to 1. */
  usage: number | null;
  memory: Usage | null;
  /** Degrees Celsius. */
  temperature: number | null;
  /** Watts. */
  power: { draw: number; limit: number | null } | null;
}

export interface VmInfo {
  id: string;
  name: string;
  /** The user gave it this name, so it goes by it instead of by its repositories. */
  named: boolean;
  provider: ProviderId;
  providerLabel: string;
  sandboxId: string | null;
  /** The VM's own page at its provider, where VM Bridge knows its address. */
  providerPage: string | null;
  size: VmSize;
  /**
   * The size, after the provider behind ComputeSDK where there is one, or the machine for the user's own, such as
   * "t3.large, spot".
   */
  sizeLabel: string;
  /** Why VM Bridge picked its provider and size. Null when it did not. */
  reason: string | null;
  /** It runs on a machine the user already has (AWS): it starts rather than being created, and is freed, not deleted. */
  existingMachine: boolean;
  state: VmState;
  error: string | null;
  createdAt: number;
  lastActivityAt: number | null;
  lastConnectedAt: number | null;
  lastSleptAt: number | null;
  /** Minutes it sits idle before it sleeps. */
  idleMinutes: number;
  /** The user asked for it to sleep as soon as nothing runs on it. */
  sleepWhenDone: boolean;
  /** When the idle timer will put the VM to sleep, if it is awake and idle. */
  sleepsAt: number | null;
  projects: string[];
  sessions: VmSession[];
  /** From the last time the VM's OpenCode answered, which stays while the VM sleeps. */
  openCodeSessions: VmOpenCodeSession[];
  t3Version: string | null;
  /** T3 on the VM has not started with the current sign-ins and environment variables yet. */
  updatePending: boolean;
  /** The T3 version the VM moves to just before it next sleeps. Null when it runs the current one. */
  t3Update: { version: string; installing: boolean } | null;
  /** The latest resource reading while the VM is awake. */
  stats: VmStats | null;
  /** Its highest readings over the last 7 days. Null: none was taken. */
  peak: VmPeak | null;
  /** The VM has not got the installed skills or synced instructions yet. A sleeping VM gets them when it wakes. */
  skillsPending: boolean;
  /** The latest background failure on this VM not since put right, such as a failed sleep that may leave it running. */
  problem: string | null;
  /** For VMs on spot instances: how likely the provider is to take it back. */
  spotRisk: SpotRisk | null;
  cost: VmCost;
  progress: VmProgress | null;
  /** The largest folders that can be deleted, when a full disk kept the VM from waking. */
  fullDisk: VmFolder[] | null;
  /** The move to another provider this VM is in, or its last one while there is something to say about it. */
  move: VmMove | null;
  /** This is the old VM a move left asleep: where its work is now, such as "vm-3f2a1c on Daytona". It only waits to be deleted. */
  movedTo: string | null;
  /** This VM is new and being filled by a move: the name of the VM moving here. */
  movingFrom: string | null;
  /** Set once the user said they do not trust the VM: nothing wakes it, and what it held that needs replacing. */
  distrusted?: { at: number; held: HeldCredential[] };
}

/** Something a VM was given that works outside it too. Its value never leaves VM Bridge's server. */
export interface HeldCredential {
  kind: "github" | "github-owner" | "env" | AgentKind;
  /** The GitHub login, the owner a GitHub token is for, the sign-in's name or the variable's name. Empty for a sign-in no longer saved. */
  name: string;
  method: "classic" | "fine-grained" | AgentAuthMethod | null;
  /** VM Bridge still uses a value the VM had. False once that value was replaced or removed. */
  inUse: boolean;
  /** How many other values of it the VM had, from before a change. */
  earlier: number;
  /** The saved sign-in to replace, for an agent's. */
  profileId: string | null;
}

/** What a VM costs, estimated in US dollars as the Usage page does. */
export interface VmCost {
  /** Per hour in its current state, without storage billed per GiB. Null: the price is not known. */
  hourly: number | null;
  /** It is billed for its disk alone. */
  diskOnly: boolean;
  /** Since the start of this month, in VM Bridge's time zone. */
  month: Estimate;
}

/** A VM as paired devices get it from `/api/vmbridge/vms`, with its projects by name. What it held is for the dashboard alone. */
export type DeviceVm = Omit<VmInfo, "projects" | "distrusted"> & { projects: Pick<ProjectInfo, "id" | "title" | "url">[] };

/**
 * One line of what `/api/vmbridge/vms` answers while it makes, wakes, sleeps or deletes a VM. The last one is the VM, as
 * it was for a deleted one, or the error.
 */
export type VmActionEvent = { step: string } | { detail: string } | { error: string } | { vm: DeviceVm };

/**
 * One line of what `POST /api/vmbridge/exec` answers, for `vmbridge exec`: how the VM gets ready, the command's output as
 * it comes, then its exit code. An error instead means VM Bridge could not run it, or not to its end.
 */
export type ExecEvent = { step: string } | { detail: string } | { notice: string } | { stdout: string } | { stderr: string } | { exit: number } | { error: string };

/** What a step of a VM's start waits on: its provider, the setup on the VM, or T3. */
export type StartPart = "provider" | "vm" | "t3";

export interface StartStep {
  /** In a few plain words, such as "Starting T3". */
  name: string;
  part: StartPart;
  ms: number;
}

/** A VM being created, woken or connected to now. */
export interface VmProgress {
  /** Every step so far with when it began, the last one still running. Never empty. */
  steps: { name: string; startedAt: number }[];
  /** How long this usually takes on the VM's provider. Null when unknown, as for a reconnect. */
  usualMs: number | null;
}

/** A create, first start or wake of a VM that ended. */
export interface VmStart {
  /** When it ended. */
  at: number;
  kind: "create" | "start" | "wake";
  durationMs: number;
  /** In order. Empty for one from before VM Bridge kept them. */
  steps: StartStep[];
  /** Why it failed, during its last step. Null when it worked. */
  error: string | null;
}

/** The highest memory and CPU readings of a VM, each from its own moment. Null: not known. */
export interface VmPeak {
  memory: Usage | null;
  /** Share of its vCPUs, 0 to 1. */
  cpu: number | null;
}

/** Where `vb port` finds a server: the VM, and the port it has there. */
export interface VmPort {
  vmId: string;
  name: string;
  port: number;
}

/** How much of a file `vb cp` sends or asks for at once. VM Bridge takes no larger request body. */
export const copyPartBytes = 2 * 1024 * 1024;

/** One line of what VM Bridge answers `vb cp`. The last one is what was asked for, or the error. */
export type CopyEvent =
  | { step: string }
  | { detail: string }
  | { error: string }
  | { file: { size: number; mode: number; sha256: string } }
  | { to: { id: string; path: string } }
  | { done: true };

/** What the thread ID of a `vb shell` starts with. T3 ties every terminal to a thread, and these belong to none. */
export const shellThreadPrefix = "vb-shell-";

/** Where an installed skill comes from: skills.sh, a folder on the machine running VM Bridge, or the dashboard. */
export type SkillSource = "skills.sh" | "local" | "upload";

/** A skill VM Bridge installs on every VM. */
export interface SkillInfo {
  /** Its folder name on the VMs. */
  name: string;
  source: SkillSource;
  /** `owner/repo` for skills.sh, the folder for a local skill, empty for an upload. */
  ref: string;
  description: string | null;
  updatedAt: number;
}

/** A skill found in this machine's Claude Code or Codex skill folders. */
export interface LocalSkill {
  name: string;
  path: string;
  description: string | null;
  installed: boolean;
}

/** An agent's global instructions file found on the machine running VM Bridge. */
export interface InstructionFile {
  agent: AgentKind;
  path: string;
  /** Every VM gets it, at the path that agent reads. */
  sync: boolean;
}

/** The instructions files that can be pasted in the dashboard. Codex and OpenCode read AGENTS.md, Claude Code CLAUDE.md. */
export const instructionNames = ["AGENTS.md", "CLAUDE.md"] as const;
export type InstructionName = (typeof instructionNames)[number];

/** Which pasted file each agent reads. A pasted file wins over that agent's file on the machine running VM Bridge. */
export const instructionFor: Record<AgentKind, InstructionName> = { claude: "CLAUDE.md", codex: "AGENTS.md", opencode: "AGENTS.md" };

/** One file of a skill, relative to its folder. */
export interface SkillFile {
  path: string;
  /** Base64, so scripts and images survive as they are. */
  data: string;
  executable?: boolean;
}

/**
 * Limits for a pasted instructions file and an uploaded skill. A skill is stored sealed as one row, base64 twice
 * over, so 1 MB of files stays under the 2 MB a Durable Object row can hold.
 */
export const uploadLimits = { instructionBytes: 256 * 1024, skillBytes: 1024 * 1024, skillFiles: 100 };

/** A usable skill folder name, which is also its name on the VMs. */
export const skillNamePattern = /^[A-Za-z0-9][\w.-]{0,99}$/;

const utf8 = new TextEncoder();

/**
 * What is wrong with an uploaded skill's files, by path and decoded size, or null when nothing is. The dashboard checks
 * before sending, and the server again, since anyone can call its API.
 */
export function skillUploadProblem(name: string, files: { path: string; size: number }[]): string | null {
  if (!skillNamePattern.test(name)) return `${name || "That"} is not a usable skill name. Use letters, digits, dots, dashes and underscores.`;
  if (files.length > uploadLimits.skillFiles) return `${name} has more than ${uploadLimits.skillFiles} files.`;
  const paths = new Set<string>();
  let bytes = 0;
  for (const file of files) {
    const parts = file.path.split("/");
    // Relative, inside the skill's folder, and nothing a shell or the VM's file system would read differently.
    // File systems limit names in bytes, so lengths are UTF-8 bytes.
    const unsafe =
      utf8.encode(file.path).length > 500 ||
      /[\x00-\x1f\\]/.test(file.path) ||
      parts.some((part) => !part || part === "." || part === ".." || utf8.encode(part).length > 255);
    if (unsafe) return `${name} has a file outside its folder or with an unusable name: ${file.path.slice(0, 100)}`;
    if (paths.has(file.path)) return `${name} has ${file.path} twice.`;
    paths.add(file.path);
    bytes += file.size;
  }
  // A file and a folder of the same name cannot both be written.
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (paths.has(parts.slice(0, i).join("/"))) return `${name} has ${parts.slice(0, i).join("/")} as both a file and a folder.`;
    }
  }
  if (bytes > uploadLimits.skillBytes) return `${name} is larger than 1 MB.`;
  if (!paths.has("SKILL.md")) return `${name} has no SKILL.md at its top.`;
  return null;
}

export interface SkillSearchResult {
  /** `owner/repo` */
  source: string;
  skillId: string;
  name: string;
  installs: number;
}

/** T3's colors for a project's letters. */
export type ProjectIconColor =
  | "gray" | "red" | "orange" | "amber" | "yellow" | "lime" | "green" | "emerald" | "teal"
  | "cyan" | "sky" | "blue" | "indigo" | "violet" | "purple" | "fuchsia" | "pink" | "rose";

/** The icon T3 shows for a project: its repository's logo, or letters or an emoji. */
export type ProjectIcon =
  | { kind: "image"; url: string }
  | { kind: "monogram"; text: string; color: ProjectIconColor }
  | { kind: "emoji"; emoji: string };

export interface ProjectInfo {
  id: string;
  title: string;
  icon: ProjectIcon;
  url: string;
  branch: string | null;
  /** VMs holding the project, primary first. */
  vmIds: string[];
  createdAt: number;
}

export interface Setup {
  provider: boolean;
  github: boolean;
  agents: boolean;
}

export const agentKinds = ["codex", "claude", "opencode"] as const;
export type AgentKind = (typeof agentKinds)[number];

/** The agents `vb` opens in a worktree on a VM, such as `vb codex`. The dashboard manages no sign-ins for Pi, Grok Build and Droid. */
export const launchKinds = [...agentKinds, "pi", "grok", "droid"] as const;
export type LaunchKind = (typeof launchKinds)[number];

/**
 * How a profile signs its agent in. `chatgpt`: Codex device sign-in. `setup-token`: `claude setup-token`.
 * `auth-token`: ANTHROPIC_AUTH_TOKEN, optionally sent to an Anthropic-compatible base URL. `api-key`: OpenCode key.
 */
export type AgentAuthMethod = "chatgpt" | "setup-token" | "auth-token" | "api-key";

/** An agent sign-in saved in VM Bridge. Each agent uses one profile at a time on every VM. */
export interface AgentProfile {
  id: string;
  agent: AgentKind;
  method: AgentAuthMethod;
  name: string;
  /** The ChatGPT account email, or the base URL an Anthropic token goes to. */
  detail: string | null;
  createdAt: number;
  inUse: boolean;
  /** Set when the sign-in stopped working, such as a Codex sign-in that can no longer refresh. */
  error: string | null;
}

/** A Claude sign-in waiting for the code claude.ai shows after approval. */
export interface ClaudeLogin {
  id: string;
  url: string;
}

/** A Codex device sign-in in progress. */
export interface CodexLogin {
  id: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: number;
  status: "pending" | "done" | "failed";
  error: string | null;
}

/** The GitHub account VM Bridge's personal access token belongs to. */
export interface GitHubAccount {
  login: string;
  name: string | null;
  avatarUrl: string;
  profileUrl: string;
  /** The address VMs commit with: GitHub's private noreply address for the account. */
  email: string;
  /** A classic token's scopes. Null for fine-grained tokens, which have no scope list. */
  scopes: string[] | null;
  expiresAt: number | null;
  checkedAt: number;
  /** Present when an owner token could not see any repositories for its configured owner. */
  warning?: string | null;
}

/** A GitHub App the user made for VM Bridge on one account. It gives VMs tokens that last an hour. */
export interface GitHubAppInfo {
  id: number;
  name: string;
  /** The account or organization it is on, whose repositories it can reach. */
  owner: string;
  avatarUrl: string;
  /** Installed on GitHub, so VMs get its tokens. */
  installed: boolean;
  error: string | null;
  /** GitHub's page to install it, and to choose its repositories later. */
  installUrl: string;
  settingsUrl: string;
}

/** GitHub's form that makes an app, filled in. The browser posts `manifest` to `action`. */
export interface GitHubAppForm {
  action: string;
  manifest: string;
}

/** What a VM holding the repository gets for it: an app's one-hour token, the saved token, or nothing. */
export interface GitHubRepositoryAccess {
  /** `owner/name` */
  repo: string;
  access: "app" | "token" | "none";
}

export interface BridgeSettings {
  /** The name T3 shows for this machine. */
  machineName: string;
  /** The size new VMs on each provider get unless a repository rule picks one. Missing: the provider's default size. */
  vmSizes: Partial<Record<ProviderId, VmSize>>;
  /** Minutes each provider's VMs sit idle before they sleep. Missing: the provider's default. */
  providerIdleMinutes: Partial<Record<ProviderId, number>>;
  /** VM Bridge picks the provider and size of new VMs. Repository rules still win. */
  pickVms: boolean;
  t3Version: string | null;
  /** Set in T3 on every VM. */
  agentFeedback: AgentFeedbackMode;
}

/** A newer VM Bridge release. Only the release binary and a Worker check, so it is null when run from source. */
export interface BridgeUpdate {
  version: string;
  /**
   * How to move to it. "dashboard": the dashboard installs it and restarts the background service. "command":
   * `vmbridge update` in a terminal. "cloudflare": bring the release into the Worker's GitHub repository, which deploys it.
   */
  how: "dashboard" | "command" | "cloudflare";
  /** The dashboard started installing it, and VM Bridge has not restarted yet. */
  installing: boolean;
  /** Why the last install from the dashboard failed. */
  error: string | null;
}

export interface Overview {
  bridge: { id: string; version: string; startedAt: number; update: BridgeUpdate | null };
  setup: Setup;
  /** Added providers, in the order they were added. */
  providers: ProviderInfo[];
  defaultProvider: ProviderId | null;
  repoRules: RepoRule[];
  repoSetups: RepoSetup[];
  github: GitHubAccount | null;
  githubOwners: { owner: string; account: GitHubAccount }[];
  githubApps: GitHubAppInfo[];
  /** The GitHub repositories VM Bridge holds, once an app is installed. */
  githubAccess: GitHubRepositoryAccess[];
  agents: AgentProfile[];
  /** Names of the environment variables every VM gets. Their values never leave VM Bridge's server. */
  env: string[];
  settings: BridgeSettings;
  clients: ClientInfo[];
  /** T3 clients keep reaching VM Bridge but never open a connection, as when their browser refuses its answers. */
  connectTrouble: { since: number; reads: number } | null;
  vms: VmInfo[];
  projects: ProjectInfo[];
  skills: SkillInfo[];
  /** Every skill on this machine is installed and kept in sync, not only the ones picked. */
  syncLocalSkills: boolean;
  instructions: InstructionFile[];
  /** Instructions files pasted in the dashboard. Their text comes from `GET /instructions`. */
  savedInstructions: InstructionName[];
  /** VM Bridge can read skills and instructions files on the machine it runs on. False on Cloudflare Workers. */
  machine: boolean;
  /** Where the password is changed instead of the dashboard, such as a Worker's secret. Null when the dashboard changes it. */
  passwordSource: string | null;
  /** The fewest characters a new password can have, and whether the internet can try the one in use, a shorter one. */
  password: { minLength: number; short: boolean };
  budget: BudgetStatus;
  notifications: NotificationAddress | null;
}

export const notificationKinds = ["ntfy", "slack", "webhook"] as const;
export type NotificationKind = (typeof notificationKinds)[number];

/** Where VM Bridge tells the user about threads. The address is a secret: only its host leaves VM Bridge's server. */
export interface NotificationAddress {
  kind: NotificationKind;
  host: string;
}

/** The monthly budget and this month's estimated spend against it. */
export interface BudgetStatus {
  /** In US dollars. Null: no budget. */
  monthlyUsd: number | null;
  /** Refuse new VMs and wakes once the month's estimate reaches the budget. */
  stopAtLimit: boolean;
  /** Since the start of `monthStart`'s month, in VM Bridge's time zone (UTC on Workers). */
  spent: Estimate;
  monthStart: number;
  /** "warning" from 80% of the budget, "over" from 100%. Always "ok" without a budget. */
  level: "ok" | "warning" | "over";
}

/** A provider's published prices, in US dollars, for the machines VM Bridge creates. Null: the provider does not publish it. */
export interface ProviderPricing {
  provider: ProviderId;
  label: string;
  /** The pricing page the numbers come from. */
  source: string;
  /** When they were read from it, YYYY-MM-DD. */
  asOf: string;
  sizes: SizePrice[];
  /** Disk or snapshot storage per GiB-month. Null when included or not published. */
  storageGibMonth: number | null;
  sleeping: string;
  snapshots: string;
  plans: string;
  /** Why an estimate may be off, such as billing only busy CPU. */
  caveat?: string;
}

/** One size's machine and prices. A null price is not published, or each VM has its own (AWS), shown with its usage. */
export interface SizePrice {
  size: VmSize;
  label: string;
  /** Per hour while running, at full use. */
  runningHourly: number | null;
  /** Per hour while asleep, before storage billed per GiB. */
  asleepHourly: number | null;
}

/** An estimated cost in US dollars. `partial` when part of the time has no published price. */
export interface Estimate {
  amount: number;
  partial: boolean;
}

export interface VmUsage {
  vmId: string;
  name: string;
  provider: PastProviderId;
  size: VmSize;
  /** The machine it ran on, when its provider prices each VM on its own, such as "t3.large, spot". */
  machine: string | null;
  /** `machine`, else the size's, such as "4 vCPU, 16 GB". */
  sizeLabel: string;
  awakeMs: number;
  asleepMs: number;
  /** The VM was deleted since. */
  deleted: boolean;
  estimate: Estimate;
}

export interface ProviderUsage {
  provider: PastProviderId;
  awakeMs: number;
  asleepMs: number;
  estimate: Estimate;
}

/** A repository's share of its VMs' time and cost: by the turns each VM ran for it, or even when a VM ran none. */
export interface RepoUsage {
  /** `owner/name` for GitHub, else the URL. Null: turns without a repository, and VMs that held none. */
  repo: string | null;
  awakeMs: number;
  vms: number;
  estimate: Estimate;
}

/** A thread's share of its VMs' cost, by its share of the turns they ran. */
export interface ThreadUsage {
  threadId: string;
  /** Null: the thread or its VM was deleted since. */
  title: string | null;
  repo: string | null;
  turns: number;
  estimate: Estimate;
}

/** The report's hours at the prices of another provider the user added, where that is cheaper. */
export interface HoursElsewhere {
  provider: ProviderId;
  /** VMs compared: those with a size `provider` has too, at the same vCPUs and memory. */
  vms: number;
  /** What their hours cost where they ran. */
  current: Estimate;
  /** What the same hours would cost there, in US dollars. */
  there: number;
}

/** Base snapshots or sleep checkpoints kept on one provider. */
export interface SnapshotUsage {
  provider: PastProviderId;
  kind: "base" | "checkpoint";
  count: number;
  /** Total time they were kept. */
  heldMs: number;
}

/** Usage and estimated costs between `from` and `to`. */
export interface UsageReport {
  from: number;
  to: number;
  prices: ProviderPricing[];
  providers: ProviderUsage[];
  vms: VmUsage[];
  /** Most expensive first. Together they cost `total`. */
  repos: RepoUsage[];
  /** The ten most expensive. */
  threads: ThreadUsage[];
  /** Where the same hours would cost the least. Null: nowhere the user added is cheaper, or nothing compares. */
  elsewhere: HoursElsewhere | null;
  snapshots: SnapshotUsage[];
  total: Estimate;
}

/** One provider's time and estimated cost on one day. */
export interface ProviderDay {
  provider: PastProviderId;
  awakeMs: number;
  asleepMs: number;
  estimate: Estimate;
}

/** One calendar day in the dashboard's time zone. */
export interface AnalyticsDay {
  /** The midnight it starts at. */
  start: number;
  providers: ProviderDay[];
  created: number;
  deleted: number;
  wakes: number;
  sleeps: number;
  /** Threads with a turn that day. */
  threads: number;
  turns: number;
  /** Provider null: the error names no provider or VM. */
  errors: { provider: PastProviderId | null; count: number }[];
}

/** VMs created, woken and put to sleep on one provider. Times are medians, null when none was timed. */
export interface ProviderActivity {
  provider: PastProviderId;
  created: number;
  deleted: number;
  wakes: number;
  sleeps: number;
  /** The provider making the VM. */
  createMs: number | null;
  /** A new VM's first start: installing and connecting. */
  startMs: number | null;
  /** Waking from sleep until connected. */
  wakeMs: number | null;
}

export interface SizeActivity {
  provider: PastProviderId;
  size: VmSize;
  /** Such as "4 vCPU, 16 GB". */
  label: string;
  vms: number;
  awakeMs: number;
}

export interface RepoActivity {
  /** `owner/name` for GitHub, else the URL. */
  repo: string;
  awakeMs: number;
  threads: number;
  turns: number;
}

/** Turns one agent and model ran. */
export interface AgentActivity {
  /** Display name, such as Codex. */
  agent: string;
  /** Its name, as `VmSession.model` has it. */
  model: string | null;
  threads: number;
  turns: number;
}

/** Everything VM Bridge recorded between `from` and `to`, by day where it helps. */
export interface AnalyticsReport {
  from: number;
  to: number;
  days: AnalyticsDay[];
  providers: ProviderActivity[];
  sizes: SizeActivity[];
  repos: RepoActivity[];
  agents: AgentActivity[];
  snapshots: SnapshotUsage[];
  /** Threads with a turn in the range. */
  threads: number;
  total: Estimate;
}

export interface TrafficEvent {
  id: number;
  at: number;
  kind: "rpc" | "http" | "provider" | "system";
  operation: string;
  clientId?: string;
  vmId?: string;
  /** The VM's name then, for once it is deleted. Not on requests. */
  vmName?: string;
  provider?: ProviderId;
  status?: "ok" | "error";
  /** Why it failed, or why a device's connection ended. */
  reason?: string;
  durationMs?: number;
}

export type LiveMessage =
  | { type: "traffic"; event: TrafficEvent }
  | { type: "overview"; overview: Overview }
  /** Shown as a browser notification, once the user allowed them. Notices with the same `tag` replace each other. */
  | { type: "notice"; tag: string; title: string; body: string };

export interface PairingUrl {
  kind: AddressKind;
  label: string;
  url: string;
}

export interface CreatedPairing {
  link: PairingLink;
  urls: PairingUrl[];
}

/** How OpenCode connects to a project: an address for each way VM Bridge can be reached, and the project's password. */
export interface OpenCodeConnection {
  urls: Address[];
  password: string;
  /**
   * What OpenCode's QR codes carry: a one-use code that trades for a session token at any of `urls`, VM Bridge's own
   * addresses without the project's path. Null when only this machine can reach VM Bridge.
   */
  pairing: { code: string; urls: string[]; expiresInSeconds: number } | null;
}

/** One line of `POST /api/vmbridge/<agent>`'s answer, for `vmbridge opencode` and its like for other agents: a step, a warning, then ready or an error. */
export type OpenCodeLaunchEvent =
  | { step: string }
  /** What the current step is doing now, such as which part of a wake. The next step replaces it. */
  | { detail: string }
  | { notice: string }
  | { error: string }
  | {
      ready: {
        /** The agent's address, under the VM Bridge address the request went to. */
        path: string;
        password: string;
        projectId: string;
        project: string;
        /** The repository's page, when it is on GitHub. */
        repositoryUrl: string | null;
        vmId: string;
        vm: string;
        /** The VM's provider, as people know it, such as "Boat". */
        provider: string;
        /** The worktree's name, which `DELETE /api/vmbridge/<agent>` takes with the two ids to remove it. */
        name: string;
        /** The worktree on the VM. */
        directory: string;
        branch: string;
        /** The branch the worktree started from. */
        base: string | null;
        /** The OpenCode session last prompted in it, when it was opened again and has one. */
        sessionId: string | null;
        /** Where an agent without a server of its own runs, such as Claude Code. */
        terminal?: AgentTerminal;
      };
    };

/** A terminal on the VM an agent runs in, reached with T3's terminal requests at the ready event's `path`. */
export interface AgentTerminal {
  threadId: string;
  terminalId: string;
  /** The worktree, as clients name it. */
  cwd: string;
  /** Starts the agent from the terminal's shell, in the shell's place. */
  command: string;
  /** What the terminal prints just before the agent's own output. Everything up to it is the shell's. */
  marker: string;
  /** The agent's process when it already runs in the terminal. The shell that starts it has the same one. */
  pid: number | null;
}

/** A pull request on GitHub, by the state it shows there. */
export interface PullRequest {
  number: number;
  url: string;
  state: "open" | "draft" | "merged" | "closed";
}

/** A pull request with its last commit's checks and its review, both null when it is not open or VM Bridge has no GitHub token. */
export interface PullRequestStatus extends PullRequest {
  checks: "passing" | "failing" | "running" | null;
  review: "approved" | "changes requested" | "review required" | null;
}

/** `GET <worktree address>/vmbridge/status`, for `vmbridge opencode`'s sidebar. Asking wakes no VM. */
export interface OpenCodeWorktreeStatus {
  /** From git on the VM while it is awake, else the branch VM Bridge last noted. */
  branch: string | null;
  pullRequest: PullRequestStatus | null;
  vm: VmState | null;
  /** How far the branch is from origin's copy of the branch it started from, while the VM is awake. */
  sync: { base: string; ahead: number; behind: number } | null;
  /** Ports that programs started in the worktree listen on, relayed at `<worktree address>/vmbridge/port/<port>/`. */
  ports: number[];
}

/** A worktree `vmbridge resume` can open again, as `GET /api/vmbridge/worktrees?remote=` lists them. */
export interface OpenCodeWorktree {
  name: string;
  /** The agent it was made for, which opens it again. */
  agent: LaunchKind;
  /** The branch it is on, as its VM last said. It starts as `<agent>/<name>`, and an agent may switch it. */
  branch: string;
  base: string | null;
  vm: string;
  /** Whether its VM sleeps, so opening it wakes the VM first. */
  asleep: boolean;
  /** Whether the agent works on its own now or waits for the user. Null while the VM sleeps or has not said. */
  state: "working" | "waiting" | null;
  /** The branch's pull request on GitHub, when it has one and VM Bridge could ask. */
  pullRequest: PullRequest | null;
  /** The start of the last prompt in it. */
  lastPrompt: string | null;
  /** ISO times. */
  createdAt: string;
  lastUsedAt: string;
}

/** `GET /api/vmbridge/worktrees?remote=`: the repository's project and its worktrees, last used first. `/api/vmbridge/opencode` and its like answer one agent's. */
export interface OpenCodeWorktrees {
  project: string | null;
  worktrees: OpenCodeWorktree[];
}

export interface ApiError {
  error: string;
}

/** What the record of sign-ins, devices and secrets says happened. */
export type AccessAction =
  | "signed-in"
  | "sign-in-failed"
  | "signed-out"
  | "browser-ended"
  | "password-changed"
  | "link-created"
  | "link-removed"
  | "device-paired"
  | "token-created"
  | "device-changed"
  | "device-removed"
  | "project-password-shown"
  | "project-password-changed"
  | "secret-changed"
  | "secret-removed"
  | "vm-distrusted"
  | "vm-trusted";

export interface AccessEvent {
  id: number;
  at: number;
  action: AccessAction;
  /** What it was about, by name: a device, a project or a secret. Never the secret itself. */
  subject: string | null;
  /** The browser or terminal it came from. */
  device: string | null;
  address: string | null;
  /** Failed sign-ins close together from one address are one event, with how many there were. */
  count: number;
}

/** A browser signed in to the dashboard. */
export interface SignedInBrowser {
  id: string;
  /** Such as "Chrome on Mac". Null for one signed in before VM Bridge noted it. */
  name: string | null;
  address: string | null;
  signedInAt: number;
  lastUsedAt: number | null;
  /** The browser asking. */
  current: boolean;
}

export interface AccessReport {
  browsers: SignedInBrowser[];
  /** The newest first. */
  events: AccessEvent[];
}
