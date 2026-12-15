import { providerIds, type ProviderId } from "@vmbridge/contracts";
import type { Hub } from "./hub.ts";
import { str } from "./types.ts";

interface PeerRun {
  source: string;
  threadId: string;
  runId: string;
  vmId?: string;
}

/** A pending run can prepare its machine before T3 asks for link approval. No T3 credential
 * is minted here. A retry of a card or CLI request must never create a second sandbox. */
export async function preparePeerRun(
  hub: Hub,
  run: PeerRun,
  provider: ProviderId | undefined,
  create: boolean,
  signal: AbortSignal,
  authorized: () => boolean,
) {
  const { source, threadId, runId } = run;
  const { store, settings, fleet } = hub;
  const key = JSON.stringify(["run", source, threadId, runId]);
  const reservations = settings.get("provisionedLinks");
  const check = () => {
    signal.throwIfAborted();
    if (!authorized() || store.threadVm(threadId) !== source) throw new Error("Link permission or thread owner changed.");
  };
  check();
  let target = reservations[key];
  if (target === "pending") throw new Error("This run is already preparing its machine.");
  const projectId = str(hub.vmThreads(source).find((row) => row.id === threadId)?.projectId);
  const project = projectId ? store.project(projectId) : undefined;
  if (!target) {
    if (!provider) throw new Error("Prepare a machine for this run first.");
    const candidates = store.vms().filter((vm) => vm.id !== source && vm.provider === provider && (!run.vmId || vm.id === run.vmId) &&
      (vm.state === "ready" || vm.state === "sleeping") && vm.sandboxId && !fleet.leased(vm.id));
    const ranked = (id: string) => Number(project?.vms.some((row) => row.vmId === id) ?? false) * 2 + Number(!!fleet.backend(id));
    candidates.sort((a, b) => ranked(b.id) - ranked(a.id) || a.id.localeCompare(b.id));
    target = candidates[0]?.id;
    if (!target && run.vmId) throw new Error("The selected VM is unavailable.");
    if (!target && !create) throw new Error("No available machine. Creating one requires confirmation and may incur charges.");
    settings.set("provisionedLinks", { ...reservations, [key]: "pending" });
    try {
      target ??= (await fleet.create({ provider, discardOnError: true })).id;
    } finally {
      const next = settings.get("provisionedLinks");
      if (target) next[key] = target;
      else delete next[key];
      settings.set("provisionedLinks", next);
    }
  }
  check();
  const vm = store.vm(target);
  if (!vm || vm.state === "gone" || (run.vmId && vm.id !== run.vmId) || (provider && vm.provider !== provider)) throw new Error("The reserved machine is unavailable or uses a different provider.");
  const release = fleet.lease(target);
  try {
    await fleet.ensure(target);
    check();
    if (project?.vms.some((row) => row.vmId === source)) await fleet.prepareLinkedProject(target, project.id);
    check();
    return vm;
  } finally {
    release();
  }
}

export async function prepareRunRequest(hub: Hub, clientId: string, request: Request) {
  const authorized = () => hub.managesLinks(clientId);
  if (!authorized()) return Response.json({ error: "This device cannot manage links." }, { status: 403 });
  if (request.method === "GET") {
    const machines = hub.store.vms().filter((vm) => vm.state !== "gone")
      .map(({ id, name, provider, state }) => ({ id, name, provider, state }));
    return Response.json({ providers: hub.settings.get("providers"), machines });
  }
  const input = await request.json().catch(() => null) as { provider?: unknown; vmId?: unknown; threadId?: unknown; create?: unknown } | null;
  const provider = providerIds.find((id) => id === input?.provider);
  const threadId = str(input?.threadId);
  const vmId = str(input?.vmId);
  if (!provider || !threadId || (input?.vmId !== undefined && !vmId) || (input?.create !== undefined && typeof input.create !== "boolean")) {
    return Response.json({ error: "Choose a provider and an active thread." }, { status: 400 });
  }
  const source = hub.store.threadVm(threadId);
  const activeRun = () => source && str(hub.vmThreads(source).find((row) => row.id === threadId)?.activeRunId);
  const runId = activeRun();
  if (!source || !runId) return Response.json({ error: "Start a run on VM Bridge first." }, { status: 409 });
  try {
    const vm = await preparePeerRun(hub, { source, threadId, runId, vmId }, provider, input?.create === true, request.signal,
      () => authorized() && activeRun() === runId);
    const environmentId = str(hub.nativeConfig(vm.id)?.environment?.environmentId);
    if (!environmentId) throw new Error();
    const links = await hub.fleet.backend(source)?.call<{ links: { environmentId: string; status: string }[] }>("peerLinks.list", {}, 30_000, request.signal);
    if (!authorized() || activeRun() !== runId) throw new Error();
    const linked = links?.links.some((row) => row.environmentId === environmentId && row.status === "reachable") ?? false;
    return Response.json({ vmId: vm.id, provider, environmentId, linked, ...(!linked && { url: "https://run.vmbridge.invalid" }) });
  } catch {
    return Response.json({ error: "Could not prepare this run. Check the provider, available machines and budget. Creation needs explicit approval." }, { status: 409 });
  }
}
