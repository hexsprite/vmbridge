import type { Estimate, PastProviderId, PricedSize, ProviderId, ProviderInfo, ProviderPricing, VmShape, VmSize } from "@vmbridge/contracts";
import { agent37Rates } from "./providers/agent37.ts";
import { isProvider, providers, sizeOf } from "./providers/index.ts";
import { microsandboxRates } from "./providers/microsandbox.ts";

/**
 * Each provider's published prices for the machines VM Bridge creates, read from its pricing page on `asOf`.
 * In US dollars. A price the provider does not publish is null and shows as unknown, never as a guess. Update `asOf`
 * with any change.
 */
interface Published {
  source: string;
  asOf: string;
  /**
   * Per hour while running. `perSize` for flat machine prices, where a size missing is not published. Else per vCPU and
   * GiB of memory of the size, and per GiB of its disk (`VmShape.diskGb`) where that is billed. Null: each VM has its
   * own price, which its driver reads (see Driver.machine) and usage records.
   */
  running: { vcpuHour: number; gibHour: number; diskGibHour?: number } | { perSize: Record<VmSize, number> } | null;
  /** Per hour while VM Bridge has it asleep, before storage billed per GiB. Null: not published. */
  asleep: { diskGibHour: number } | 0 | null;
  /** It bills only the CPU, and on some the memory, in use, so its prices here are the most a VM could cost. */
  billsUse?: true;
  storageGibMonth: number | null;
  sleeping: string;
  snapshots: string;
  plans: string;
  caveat?: string;
}

const hoursPerMonth = 730;

const published: Record<ProviderId, Published> = {
  // Default (gVisor) instances, which the US has. A VM elsewhere has its own price (see Driver.machine).
  agent37: {
    source: "https://www.agent37.com/pricing?ref=vmbridge",
    asOf: "2026-12-24",
    running: agent37Rates,
    asleep: { diskGibHour: agent37Rates.diskGibHour },
    storageGibMonth: 0.08,
    sleeping: "Sleeping VMs pay for their reserved disk only.",
    snapshots: "A snapshot is a stopped copy of the VM, which pays for its reserved disk.",
    plans: "Prepaid wallet, billed per minute. $5 free credit when a card is added, and up to 32 GB of memory awake at once until the first top-up.",
    caveat: "These are US prices. In Europe and Mumbai CPU and memory cost 2.5 times as much, and your costs use that for the VMs there.",
  },
  // The user's own instances: VM Bridge reads each one's price from AWS when it wakes (see providers/aws.ts).
  aws: {
    source: "https://aws.amazon.com/ec2/pricing",
    asOf: "2026-11-23",
    running: null,
    asleep: null,
    storageGibMonth: null,
    sleeping: "A stopped instance pays only for its disks (EBS) and any public IPv4 address it keeps.",
    snapshots: "Not used by VM Bridge.",
    plans: "Your AWS account's prices. VM Bridge reads each instance's on-demand or spot price, its disks and its public IPv4 address.",
    caveat: "Costs use the price when each VM woke. Spot prices change while it runs, and data transfer is left out.",
  },
  boat: {
    source: "https://docs.boat.dev/pricing",
    asOf: "2026-12-24",
    running: { perSize: { "2x4": 0.018, "4x8": 0.036, "8x16": 0.072, "16x32": 0.2 } },
    asleep: 0,
    storageGibMonth: null,
    sleeping: "Free. A stopped VM keeps its disk for free for at least 14 days.",
    snapshots: "Automatic snapshots are free. The base snapshot for new VMs needs the $100 plan or higher, unless the account is from before December 2026. 10 are included per $20 of plan, then $0.0448 a day each.",
    plans: "From $20 a month, all of it paid back as VM time. 8 vCPU machines from $100 a month, 16 vCPU from $250. 7 day trial with a card.",
  },
  boxd: {
    source: "https://boxd.sh/pricing",
    asOf: "2026-12-24",
    running: { vcpuHour: 0.047, gibHour: 0.014 },
    // VM Bridge hibernates boxd VMs, so only the disk they have written is billed.
    asleep: 0,
    billsUse: true,
    storageGibMonth: 0.000096 * hoursPerMonth,
    sleeping: "Hibernated VMs pay only for the disk they have written.",
    snapshots: "Not published.",
    plans: "Pay as you go. $5 credit to start and $25 more when a card is added. Up to 100 VMs.",
    caveat: "boxd bills only busy vCPUs and memory in use, so the estimate is the most it could cost. An account billed in euros pays €0.039 per vCPU and €0.012 per GiB an hour.",
  },
  computesdk: {
    source: "https://www.computesdk.com/pricing",
    asOf: "2026-12-24",
    // Each provider behind it has its own price, which each VM reports.
    running: null,
    asleep: null,
    storageGibMonth: 0.05,
    sleeping: "A VM saved as files costs only its storage. A paused VM costs its provider's pause price, and ComputeSDK deletes it after 7 days.",
    snapshots: "$0.05 per GiB a month.",
    plans: "Prepaid credit, with a 5% fee when you buy it.",
    caveat: "ComputeSDK sets aside the price of the longest run you allow for each VM, and gives back what is not used.",
  },
  cubicle: {
    source: "https://cubicle.sh/pricing",
    asOf: "2026-12-24",
    running: { vcpuHour: 0.0036, gibHour: 0.0012 },
    asleep: 0,
    storageGibMonth: null,
    sleeping: "Free. A paused VM keeps its disk and memory at no charge.",
    snapshots: "Free. The plan sets how many are kept: 3 on pay as you go, 50 on Team, 200 on Scale.",
    plans: "Pay as you go has no monthly fee and is billed per second. Team is $50 a month and Scale $250, all of it paid back as VM time.",
    caveat: "Pay as you go allows 2 and 4 vCPU machines and deletes a VM left asleep for 14 days. Team adds 8 vCPU, Scale 16 vCPU, and both keep sleeping VMs.",
  },
  daytona: {
    source: "https://www.daytona.io/pricing",
    asOf: "2026-12-24",
    running: { vcpuHour: 0.0504, gibHour: 0.0162, diskGibHour: 0.000108 },
    asleep: { diskGibHour: 0.000108 },
    storageGibMonth: 0.0788,
    sleeping: "Stopped sandboxes pay for their reserved disk only.",
    snapshots: "Billed for storage, rate not published.",
    plans: "$200 free credit, no card. First 5 GiB of disk free.",
    caveat: "The estimate leaves out Daytona's first 5 GiB of free disk.",
  },
  docker: {
    source: "https://www.docker.com/pricing/",
    asOf: "2026-12-24",
    running: { vcpuHour: 0, gibHour: 0 },
    asleep: 0,
    storageGibMonth: 0,
    sleeping: "Free. A sleeping VM's memory stays in use on your computer.",
    snapshots: "Free. They take disk space on your computer.",
    plans: "No account needed. VMs run in Docker on the computer VM Bridge runs on.",
    caveat: "Docker Engine is free. Docker Desktop needs a paid plan at larger companies.",
  },
  e2b: {
    source: "https://e2b.dev/pricing",
    asOf: "2026-12-24",
    running: { vcpuHour: 0.0504, gibHour: 0.0162 },
    asleep: null,
    storageGibMonth: null,
    sleeping: "No CPU or memory charge. Storage of paused sandboxes is not published.",
    snapshots: "Not published.",
    plans: "Hobby: $100 one-time credit, 10 sandboxes, 1 hour sessions. Pro: $150 a month plus usage.",
  },
  freestyle: {
    source: "https://www.freestyle.sh/pricing",
    asOf: "2026-12-24",
    running: { vcpuHour: 0.04032, gibHour: 0.0129 },
    asleep: 0,
    storageGibMonth: 0.000086 * hoursPerMonth,
    sleeping: "Paused VMs pay for allocated storage only.",
    snapshots: "No separate price. Free plan: 10 snapshots.",
    plans: "Every plan includes 200 vCPU hours and 400 GiB hours a month. Free stops at the allowance; Hobby is $50 a month.",
  },
  instabox: {
    source: "https://instabox.sh/docs/pricing.md",
    asOf: "2026-12-24",
    running: { vcpuHour: 0.004, gibHour: 0.00225 },
    asleep: 0,
    storageGibMonth: 0.08,
    sleeping: "Paused VMs pay for disk only, and only above the plan's included disk.",
    snapshots: "Free. Free plan: 5 snapshots.",
    plans: "Free: 1 VM at a time, 4 vCPU, 8 GiB, disk included. Pro: $20 a month, credits included, 200 GiB disk.",
  },
  // Shared compute, VM Bridge's default. Performance compute (dedicated CPU) is selectable in microsandbox settings.
  microsandbox: {
    source: "https://microsandbox.dev/pricing",
    asOf: "2026-12-24",
    running: microsandboxRates.shared,
    asleep: { diskGibHour: microsandboxRates.shared.diskGibHour },
    storageGibMonth: 0.08,
    sleeping: "Stopped sandboxes pay for their retained NVMe root disk only ($0.0000625/GiB-hour).",
    snapshots: "$0.08 per GiB a month until deleted.",
    plans: "Builder is $20 a month and Teams $200, fully applied to usage. The free trial allows 1 GB of memory, too little for the smallest size here.",
    caveat: "Table shows Shared compute. Performance compute (dedicated CPU), picked in microsandbox settings, costs $0.048/vCPU-hour and $0.003/GiB-hour; usage and budget estimates use each VM's compute tier.",
  },
  railway: {
    source: "https://railway.com/pricing",
    asOf: "2026-12-24",
    // The rates for sandboxes, which are twice those for services. Published per minute.
    running: { vcpuHour: 0.000926 * 60, gibHour: 0.000463 * 60 },
    // Asleep is a checkpoint and the sandbox is destroyed: no compute. Checkpoint storage is not published.
    asleep: null,
    billsUse: true,
    storageGibMonth: null,
    sleeping: "The sandbox is destroyed, so no compute. Checkpoint storage is not published.",
    snapshots: "Checkpoints: price not published. 1,000 to 10,000 per environment by plan.",
    plans: "Hobby $5 a month with $5 usage included, Pro $20. Trial: $5 credit, 2 vCPU and 2 GB at most.",
    caveat: "Railway bills only the CPU and memory in use, so the estimate is the most it could cost.",
  },
  ssh: {
    source: "https://vmbridge.ordinity.com/docs#providers",
    asOf: "2026-12-24",
    running: { perSize: { machine: 0 } },
    asleep: 0,
    storageGibMonth: 0,
    sleeping: "Free here. The machine stays on, so whoever you rent it from still charges for it.",
    snapshots: "Not available.",
    plans: "Your own Linux machines, reached over SSH.",
    caveat: "Budgets and estimates count these VMs as free. They leave out anything you pay to rent or run the machine.",
  },
  superserve: {
    source: "https://superserve.ai/pricing",
    asOf: "2026-12-24",
    running: { vcpuHour: 0.0504, gibHour: 0.0162 },
    asleep: 0,
    storageGibMonth: 0.000108 * hoursPerMonth,
    sleeping: "Paused sandboxes pay for storage: the template plus their saved changes.",
    snapshots: "No separate price; saved changes bill as storage.",
    plans: "Developer: $20 a month, all of it usage. Pro: $250.",
  },
  vast: {
    source: "https://vast.ai/pricing",
    asOf: "2026-12-24",
    // The cheapest offers found by the driver's own search. Costs use each rented machine's price (see Driver.machine).
    running: { perSize: { "4x8": 0.051, "8x16": 0.077, "16x32": 0.103, "32x64": 0.21, "64x128": 0.367 } },
    asleep: { diskGibHour: 0.2 / hoursPerMonth },
    storageGibMonth: 0.2,
    sleeping: "A stopped VM pays only for its disk, about $0.20 per GB a month (some hosts charge $0.40).",
    snapshots: "Not available.",
    plans: "Prepaid credit, billed per second. At zero credit Vast.ai stops your VMs.",
    caveat: "These are the cheapest offers for any GPU, and picking a GPU model costs more. Your costs use the price of the machine each VM rented, without its data transfer.",
  },
  bead: {
    source: "https://bead.run/pricing.json",
    asOf: "2026-12-24",
    running: { vcpuHour: 0.004, gibHour: 0.00225 },
    asleep: null,
    billsUse: true,
    storageGibMonth: 0.06,
    sleeping: "Paused VMs pay for retained disk and memory only.",
    snapshots: "Billed for retained storage.",
    plans: "Prepaid credit, billed per second.",
    caveat: "The running estimate assumes all vCPUs are busy. Sleep charges depend on retained bytes.",
  },
};

function runningHourly(provider: ProviderId, size: VmShape, running = published[provider].running) {
  if (running === null) return null;
  if ("perSize" in running) return running.perSize[size.id] ?? null;
  return size.vcpus * running.vcpuHour + size.memoryGb * running.gibHour + (running.diskGibHour ?? 0) * (size.diskGb ?? 0);
}

function asleepHourly(provider: ProviderId, size: VmShape) {
  const { asleep } = published[provider];
  if (asleep === null || asleep === 0) return asleep;
  return asleep.diskGibHour * (size.diskGb ?? 0);
}

/** Whether a sleeping VM is billed for its disk and nothing else. */
export function asleepDiskOnly(provider: ProviderId) {
  if (isFree(provider)) return false;
  const { asleep, storageGibMonth } = published[provider];
  return asleep === 0 ? storageGibMonth !== null : asleep !== null && "diskGibHour" in asleep;
}

/** The provider's sizes, smallest first, with their prices. */
export const pricedSizes = (provider: ProviderId): PricedSize[] =>
  providers[provider].sizes.map((size) => ({
    ...size,
    runningHourly: runningHourly(provider, size),
    asleepHourly: asleepHourly(provider, size),
  }));

/** What a running price stands for (see `ProviderInfo.priceIs`). */
export function priceIs(provider: ProviderId): ProviderInfo["priceIs"] {
  if (provider === "vast") return "least";
  return published[provider].billsUse ? "most" : "exact";
}

/** Whether a provider's VMs cost nothing, as on the user's own computer. A spent budget does not hold those back. */
export const isFree = (provider: ProviderId) =>
  providers[provider].sizes.every((size) => runningHourly(provider, size) === 0 && asleepHourly(provider, size) === 0);

/**
 * US dollars an hour, awake and asleep, or null when the provider does not publish what a running VM costs. An
 * unknown price asleep counts as nothing: where providers publish one, it is a small part of running. `options` are
 * the provider's settings.
 */
export function hourlyUsd(provider: ProviderId, size: VmShape, options: Record<string, string> = {}) {
  const dedicated = provider === "microsandbox" && options.computeType === "performance";
  const running = runningHourly(provider, size, dedicated ? microsandboxRates.performance : undefined);
  return running === null ? null : { running, asleep: asleepHourly(provider, size) ?? 0 };
}

export function pricing(provider: ProviderId): ProviderPricing {
  const { running, asleep, billsUse, ...rest } = published[provider];
  return {
    ...rest,
    provider,
    label: providers[provider].label,
    sizes: pricedSizes(provider).map(({ id, label, runningHourly, asleepHourly }) => ({ size: id, label, runningHourly, asleepHourly })),
  };
}

/**
 * Whether hours there compare with hours on another provider at the same vCPUs and memory. Not where only the use is
 * billed, as VM Bridge knows just the most it could cost, nor on Vast.ai, whose VMs come with a GPU. Nor on the user's
 * own computer: free would always win, and hide which provider is the cheaper one to pay.
 */
export const comparable = (provider: PastProviderId) => isProvider(provider) && provider !== "vast" && !published[provider].billsUse && !isFree(provider);

const hourMs = 3_600_000;

/**
 * Estimated cost of time awake and asleep on one provider and size at its published prices, in US dollars. Storage
 * billed per GiB is left out: VM Bridge does not know how much each VM or snapshot holds. `partial` when time passed
 * at a price that is not published, or on a provider VM Bridge no longer supports.
 */
export function estimate(provider: PastProviderId, size: VmSize, awakeMs: number, asleepMs: number): Estimate {
  if (!isProvider(provider)) return cost(awakeMs, null, asleepMs, null);
  const shape = sizeOf(provider, size);
  return cost(awakeMs, runningHourly(provider, shape), asleepMs, asleepHourly(provider, shape));
}

/** Time awake and asleep at the given rates, in US dollars. `partial` when time passed at a rate that is unknown. */
export function cost(awakeMs: number, running: number | null, asleepMs: number, asleep: number | null): Estimate {
  return {
    amount: (awakeMs / hourMs) * (running ?? 0) + (asleepMs / hourMs) * (asleep ?? 0),
    partial: (running === null && awakeMs > 0) || (asleep === null && asleepMs > 0),
  };
}
