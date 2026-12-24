import type { ProviderId, VmShape } from "@vmbridge/contracts";
import { wakeSeconds } from "./benchmarks.ts";
import type { VmResult } from "./store.ts";

/**
 * Picks the provider and size for a new VM when "Pick the VM for me" is on (see `Fleet.plan`): every provider the
 * user added is compared, and with ComputeSDK every one behind it. Nothing here talks to a provider.
 */

/** A place a new VM could go. */
export interface Offer {
  provider: ProviderId;
  /** For ComputeSDK, the provider behind it and its name, which is what the VM's `machine` says. */
  at?: { id: string; name: string };
  size: VmShape;
  /** US dollars. */
  runningHourly: number;
  asleepHourly: number;
}

/** What a second of waiting for a wake or a build is worth, set against prices: $5 an hour. */
const waitingPerSecond = 5 / 3600;
/** Build tests are taken as run on this many vCPUs. On half as many a build counts as twice as long, so a small VM does not win on price alone. */
const testedVcpus = 4;
/** A VM in use for an hour is usually asleep for several more, which some providers bill. */
const asleepPerAwake = 5;
/** VM Bridge's own wakes count fully from this many on, and in proportion before. */
const enoughWakes = 10;
/** A provider that just failed twice is tried last for this long. */
const avoidMs = 24 * 60 * 60_000;
const gb = 2 ** 30;

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

/**
 * Best first: the lowest cost of an hour's work, which is the price plus the waiting for one wake and one build.
 * Offers with too little memory go after all others, and before those come the ones that keep failing. None is left
 * out, so a user with only bad choices still gets a VM. `results` are VM Bridge's own, newest first.
 */
export function rank(offers: Offer[], minGb: number, results: VmResult[], builds: Record<string, number | null>, now = Date.now()): Offer[] {
  const facts = offers.map((offer) => {
    const id = offer.at?.id ?? offer.provider;
    const own = results.filter((result) => result.provider === offer.provider && (!offer.at || result.machine === offer.at.name));
    const failing = own.length > 1 && own[0]!.kind === "failed" && own[1]!.kind === "failed" && now - own[0]!.at < avoidMs;
    // Working for VM Bridge says more than a failed test.
    const failsTests = builds[id] === null && !own.some((result) => result.kind !== "failed");
    const wakes = own.flatMap((result) => (result.kind === "wake" && result.durationMs !== null ? [result.durationMs / 1000] : [])).slice(0, enoughWakes);
    const listed = wakeSeconds[offer.at ? "computesdk" : "direct"][id];
    const seen = median(wakes);
    const wake = seen !== undefined && listed !== undefined ? listed + ((seen - listed) * wakes.length) / enoughWakes : (seen ?? listed);
    return { offer, wake, build: builds[id] ?? undefined, small: offer.size.memoryGb < minGb, avoid: failing || failsTests };
  });
  // Unknown speed counts as the middle of what is known: neither a reason to pick a provider nor to skip it.
  const middle = (values: (number | undefined)[]) => median(values.filter((value) => value !== undefined)) ?? 0;
  const usualWake = middle(facts.map((fact) => fact.wake));
  const usualBuild = middle(facts.map((fact) => fact.build));
  return facts
    .map(({ offer, wake = usualWake, build = usualBuild, small, avoid }) => ({
      offer,
      group: Number(small) * 2 + Number(avoid),
      cost: offer.runningHourly + asleepPerAwake * offer.asleepHourly + (wake + (build * testedVcpus) / Math.min(testedVcpus, offer.size.vcpus)) * waitingPerSecond,
    }))
    .toSorted((a, b) => a.group - b.group || a.cost - b.cost)
    .map(({ offer }) => offer);
}

/** The highest memory use VM Bridge saw while only this project's threads worked on a VM. */
export interface MemorySeen {
  peakBytes: number;
  /** Seen for two weeks or longer, so a low peak is not just a quiet day. */
  settled: boolean;
}

/** How much memory a new VM needs, and why it is not the usual size. */
export interface Need {
  /** At least this much. 0: whatever size the provider's VMs usually get. */
  minGb: number;
  /** Half the usual size is enough. */
  halve: boolean;
  why: string | null;
}

/** A VM this full gets no more threads either (see `maxMemoryUsed`). */
const fullShare = 0.8;
/** Sizes VM Bridge goes up to on its own. Bigger ones have to be asked for. */
export const mostGb = 32;
const smallestGb = 4;
const bigBuildGb = 16;
const usualGb = 8;

/** Files of projects whose builds or many packages usually need more than 8 GB, and how many make one. */
const bigBuilds: [RegExp, number][] = [
  [/\.rs$/, 300],
  [/\.(cc|cpp|cxx)$/, 500],
  [/(^|\/)build\.gradle(\.kts)?$/, 5],
  [/\.csproj$/, 15],
  [/(^|\/)package\.json$/, 25],
];

/** The memory a project needs: what it was seen to use, or before that a guess from its files. */
export function projectNeed(seen: MemorySeen | null, paths: string[]): Need {
  if (seen) {
    const used = `This project has used up to ${(seen.peakBytes / gb).toFixed(1)} GB of memory.`;
    const minGb = Math.min(mostGb, seen.peakBytes / gb / fullShare);
    return { minGb, halve: seen.settled && seen.peakBytes / gb < usualGb / 3, why: used };
  }
  const big = bigBuilds.some(([file, count]) => paths.filter((path) => file.test(path)).length >= count);
  return big ? { minGb: bigBuildGb, halve: false, why: "This looks like a big project to build." } : { minGb: 0, halve: false, why: null };
}

/** The size for a need among a provider's `sizes`, smallest first. `usual` is what its new VMs get otherwise. */
export function fit(sizes: VmShape[], usual: VmShape, { minGb, halve }: Need): VmShape | undefined {
  const atLeast = (memoryGb: number) => sizes.find((size) => size.memoryGb >= memoryGb) ?? sizes.at(-1);
  if (minGb > usual.memoryGb) return atLeast(minGb);
  if (halve && usual.memoryGb >= usualGb) return atLeast(Math.max(smallestGb, usual.memoryGb / 2));
  return sizes.find((size) => size.id === usual.id) ?? atLeast(usual.memoryGb);
}

/** A machine the user asked for in a message. */
export interface MachineRequest {
  memoryGb?: number;
  /** One of the names given to `machineRequest`. */
  name?: string;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The machine a message asks for, such as "use 16 GB" or "run this on Modal", or null. Only plain instructions count,
 * so that "fix the crash with 16 GB files" or "deploy it on Railway" ask for nothing. Code and quotes are not read.
 */
export function machineRequest(message: string, names: string[]): MachineRequest | null {
  const text = message
    .replace(/```[\s\S]*?(```|$)/g, "\n")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/^\s*>.*$/gm, "");
  const machine = "(?:vm|machine|box|sandbox)";
  const task = "(?:this|it|that|this task|this thread|everything)";
  // "Run it on Railway" is often about where the app goes.
  const thread = "(?:this|this task|this thread)";
  const start = String.raw`(?:^|[.!?,;:\n]\s*|\b(?:please|and|then|but|to|you)\s+)`;
  const known = names.length ? `(?:${names.toSorted((a, b) => b.length - a.length).map(escape).join("|")})` : "(?!)";
  const end = String.raw`(?=\s*(?:$|[.!?,;:)\n]|(?:and|then|for|to|so|because|with|please)\b))`;
  const size = String.raw`(?<gb>\d{1,3})\s?gb(?:\s+(?:of\s+)?(?:ram|memory))?`;
  const find = (pattern: string) => new RegExp(pattern, "i").exec(text)?.groups;

  const name =
    find(String.raw`${start}(?:run|do|work on)\s+${thread}\s+(?:on|in)\s+(?:an?\s+)?(?<name>${known})(?:\s+${machine})?${end}`)?.name ??
    find(String.raw`${start}(?:use|start|get|create)\s+(?:an?\s+)?(?<name>${known})\s+${machine}\b`)?.name;
  const memory =
    find(String.raw`${start}(?:use|get|give me|start|create|i need|i want)\s+(?:an?\s+)?(?:${machine}\s+with\s+)?(?:at least\s+)?${size}(?:\s+${machine})?${end}`)?.gb ??
    find(String.raw`${start}(?:run|do|work on|start|put)\s+${task}\s+(?:on|in|with)\s+(?:an?\s+)?(?:(?:${known})(?:\s+${machine})?\s+with\s+|${machine}\s+with\s+)?(?:at least\s+)?${size}(?:\s+${machine})?${end}`)?.gb;
  if (!name && !memory) return null;
  return {
    ...(memory && { memoryGb: Number(memory) }),
    ...(name && { name: names.find((entry) => entry.toLowerCase() === name.toLowerCase()) }),
  };
}

/** Why an offer was picked, for the VM's details in the dashboard: `place` is where it ranked among `choices`, from 0. */
export function mixReason(offer: Offer, place: number, choices: number) {
  if (choices < 2) return null;
  const price = offer.runningHourly.toFixed(offer.runningHourly < 0.1 ? 3 : 2);
  return `${place ? "Next best" : "Best"} mix of price and speed of ${choices} providers, at $${price} an hour.`;
}
