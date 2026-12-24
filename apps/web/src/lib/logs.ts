import type { ProviderId, TrafficEvent, VmInfo } from "@vmbridge/contracts";

const isRequest = ({ kind }: TrafficEvent) => kind === "rpc" || kind === "http";

export const logFilters = {
  /** What happened to VMs, without the requests, which would bury it. */
  vms: { label: "VMs", match: (event) => !isRequest(event) },
  all: { label: "All", match: () => true },
  errors: { label: "Errors", match: (event) => event.status === "error" },
} satisfies Record<string, { label: string; match: (event: TrafficEvent) => boolean }>;

export type LogFilter = keyof typeof logFilters;

/** Requests that start work or send files: a prompt, a launch, an install, a tool call. They take as long as that does. */
const slowRequest = /^(OpenCode )?(POST|PUT|PATCH) |^(orchestration\.launchThread|server\.(update|refresh)Providers?|mcpApps\.callTool|projects\.createNew|pullRequests\.generateReviewGuide)$/;

/** Slow requests stand out; fast ones stay quiet, as does work that takes seconds by nature, such as a sleep or a wake. */
export function durationTone(event: TrafficEvent, ms: number) {
  if (!isRequest(event) || slowRequest.test(event.operation) || ms < 300) return "text-muted-foreground";
  return ms >= 1000 ? "text-destructive" : "text-warning";
}

/** Each VM in the log by its ID. A deleted one goes by the name its events were logged with. */
export function loggedVms(vms: VmInfo[], events: TrafficEvent[]) {
  const known = new Map<string, { name: string; provider?: ProviderId }>();
  for (const { vmId, vmName, provider } of events) {
    if (vmId && vmName) known.set(vmId, { name: vmName, provider: provider ?? known.get(vmId)?.provider });
  }
  for (const vm of vms) known.set(vm.id, vm);
  return known;
}
