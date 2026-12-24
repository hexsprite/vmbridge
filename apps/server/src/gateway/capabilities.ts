import type { ServerConfig, Wire } from "./types.ts";

/**
 * T3 features VM Bridge passes on to the VM that holds a thread or project, by the capability T3's environment
 * descriptor names them with. A fleet can mix T3 releases: a VM installs T3 as it wakes, so one that has not woken
 * since a release still runs the one before, and its config says so.
 *
 * - `every`: a read the client does another way where the capability is absent, a way every T3 serves, or a page it
 *   leaves out. Advertised only while every VM serves it, as a client given it relies on it for every thread.
 * - `any`: an action the client hides where absent. Advertised while any VM serves it, and refused on a VM that does
 *   not, whose T3 would ignore the request's flag and do something else.
 */
const relayed = {
  commandOutputStreaming: "every",
  pullRequestChecks: "every",
  issues: "every",
  threadForceStop: "any",
  sideChats: "any",
  freshContext: "any",
} as const;

type Relayed = keyof typeof relayed;

const unsupported: Record<Relayed, string> = {
  commandOutputStreaming: "This thread's VM runs a T3 release that cannot stream command output.",
  pullRequestChecks: "This project's VM runs a T3 release that cannot read pull request checks.",
  issues: "This project's VM runs a T3 release without issues.",
  threadForceStop: "This thread's VM runs a T3 release without Force stop.",
  sideChats: "This thread's VM runs a T3 release without side chats.",
  freshContext: "This thread's VM runs a T3 release that cannot start a fresh context.",
};

const fleetWide = ["threadStop", "pullRequests", "threadPullRequests", "threadPullRequestLinking", "issueLinkedThreads"] as const;
type Capability = Relayed | (typeof fleetWide)[number];

const serves = (config: ServerConfig | undefined, capability: Capability) => (config?.environment?.capabilities as Wire | undefined)?.[capability] === true;

/** The relayed capabilities to advertise for a fleet whose VMs last reported these configs. */
export function relayedCapabilities(configs: ServerConfig[]) {
  const advertised: Partial<Record<Capability, true>> = {};
  if (!configs.length) return advertised;
  for (const [capability, rule] of Object.entries(relayed) as [Relayed, "every" | "any"][]) {
    const served = (config: ServerConfig) => serves(config, capability);
    if (rule === "every" ? configs.every(served) : configs.some(served)) advertised[capability] = true;
  }
  for (const key of fleetWide) {
    if (configs.every((config) => serves(config, key))) advertised[key] = true;
  }
  return advertised;
}

/** The capability a request needs its VM's T3 to have, if any. */
function needed(tag: string, payload: Wire): Relayed | undefined {
  if (tag === "orchestration.forceStopThread") return "threadForceStop";
  if (tag === "orchestration.subscribeCommandOutput") return "commandOutputStreaming";
  if (tag === "pullRequests.checks") return "pullRequestChecks";
  if (tag.startsWith("issues.")) return "issues";
  if (tag !== "orchestration.dispatchCommand") return undefined;
  if (payload.type === "thread.fork" && payload.sideChat === true) return "sideChats";
  if (payload.type === "message.dispatch" && payload.freshContext === true) return "freshContext";
  return undefined;
}

/** Why a VM whose T3 reported `config` cannot serve this request, or undefined when it can. */
export function refusal(tag: string, payload: Wire, config: ServerConfig | undefined) {
  const capability = needed(tag, payload);
  return capability && !serves(config, capability) ? unsupported[capability] : undefined;
}

/** Nightly offers handoff under peerLinks, subject to the owning VM's managed policy. */
export function offersHandoff(config: ServerConfig | undefined) {
  const policy = config?.managedPolicy as { limits?: { linkedEnvironments?: boolean } } | undefined;
  return (config?.environment?.capabilities as Wire | undefined)?.peerLinks === true && policy?.limits?.linkedEnvironments !== false;
}
