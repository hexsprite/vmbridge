import { providerIds, type ProviderId } from "@vmbridge/contracts";
import { mayLink, ownVm } from "../placement.ts";
import type { Hub } from "./hub.ts";
import { githubName } from "./repos.ts";
import { str, type Wire } from "./types.ts";

class CreationRequired extends Error {}

export const launchPrefix = "vmbridge-run-";

function registeredProject(hub: Hub, reference: string) {
  if (!reference || reference.length > 512 || /\p{Cc}/u.test(reference)) return;
  if (hub.store.project(reference)) return reference;
  const url = URL.parse(reference);
  if (url && (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.port)) return;
  if (!url && !/^[\w.-]+\/[\w.-]+$/.test(reference)) return;
  const github = githubName(reference)?.toLowerCase();
  const matches = hub.store.projects().filter((project) =>
    project.url === reference || (github && githubName(project.url)?.toLowerCase() === github));
  return matches.length === 1 ? matches[0]!.id : undefined;
}

interface PeerRun {
  source: string;
  threadId: string;
  runId: string;
  vmId?: string;
  externalProject?: string;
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
  const key = JSON.stringify(run.externalProject
    ? ["incoming", source, threadId, runId, run.externalProject]
    : ["run", source, threadId, runId]);
  const reservations = settings.get("provisionedLinks");
  const check = () => {
    signal.throwIfAborted();
    if (!authorized() || (!run.externalProject && store.threadVm(threadId) !== source)) throw new Error("Link permission or thread owner changed.");
  };
  check();
  let target = reservations[key];
  if (target === "pending") throw new Error("This run is already preparing its machine.");
  const projectId = run.externalProject ?? str(hub.vmThreads(source).find((row) => row.id === threadId)?.projectId);
  const project = projectId ? store.project(projectId) : undefined;
  if (run.externalProject && !project) throw new Error("Choose a registered repository.");
  /** The repository the VM will hold. */
  const held = project && (run.externalProject || project.vms.some((row) => row.vmId === source)) ? project : undefined;
  if (!run.externalProject && !mayLink(store.vmOwn(source), ownVm(settings.get("repoRules"), held?.url))) {
    throw new Error("A repository kept separate can only link its own VMs.");
  }
  if (!target) {
    if (!provider) throw new Error("Prepare a machine for this run first.");
    const temporary = settings.get("temporaryVms");
    const candidates = store.vms().filter((vm) => vm.id !== source && vm.provider === provider && (!run.vmId || vm.id === run.vmId) &&
      (vm.state === "ready" || vm.state === "sleeping") && vm.distrustedAt === null && vm.sandboxId && !fleet.leased(vm.id) && !(vm.id in temporary) && hub.mayHold(held, vm.id) &&
      // One made for a thread goes with it.
      (!vm.own?.thread || vm.id === run.vmId));
    const ranked = (id: string) => Number(project?.vms.some((row) => row.vmId === id) ?? false) * 2 + Number(!!fleet.backend(id));
    candidates.sort((a, b) => ranked(b.id) - ranked(a.id) || a.id.localeCompare(b.id));
    target = candidates[0]?.id;
    if (!target && run.vmId) throw new Error("The selected VM is unavailable.");
    if (!target && !create) throw new CreationRequired("No available machine. Creating one requires confirmation and may incur charges.");
    settings.set("provisionedLinks", { ...reservations, [key]: "pending" });
    try {
      target ??= (await fleet.create({ provider, discardOnError: true, signal, url: held?.url })).id;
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
    if (held) await fleet.prepareLinkedProject(target, held.id);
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
    const machines = hub.store.vms().filter((vm) => vm.state !== "gone" && !vm.movedTo && vm.distrustedAt === null)
      .map(({ id, name, provider, state }) => ({ id, name, provider, state }));
    return Response.json({ providers: hub.settings.get("providers"), machines });
  }
  const input = await request.json().catch(() => null) as Wire | null;
  const provider = providerIds.find((id) => id === input?.provider);
  const threadId = str(input?.threadId);
  const vmId = str(input?.vmId);
  if (!provider || !threadId || (input?.vmId !== undefined && !vmId) || (input?.create !== undefined && typeof input.create !== "boolean")) {
    return Response.json({ error: "Choose a provider and an active thread." }, { status: 400 });
  }
  if (input?.launch === true || input?.senderEnvironmentId !== undefined || input?.projectId !== undefined || input?.runId !== undefined) {
    const source = str(input.senderEnvironmentId);
    const projectId = registeredProject(hub, str(input.projectId) ?? "");
    const runId = str(input.runId);
    if (!source || !projectId || !runId || [source, runId, threadId].some((id) => id.length > 512 || /\p{Cc}/u.test(id))) {
      return Response.json({ error: "Specify --from, --project and --run for an outside thread. Use a registered project." }, { status: 400 });
    }
    try {
      const vm = await preparePeerRun(hub, { source, threadId, runId, vmId, externalProject: projectId },
        provider, input.create === true, request.signal, authorized);
      const environmentId = str(hub.nativeConfig(vm.id)?.environment?.environmentId);
      if (!environmentId || !authorized()) throw new Error();
      // This selects a destination only. A launch still needs an independent grant covering
      // this exact VM. The sender header alone cannot authorize or extend a link.
      // The agent supplies the returned ID directly to t3_thread_launch. Concurrent
      // launches in one conversation cannot spend one another's reservations.
      const launchProjectId = input.launch === true
        ? launchPrefix + hub.store.encryption.fingerprint(JSON.stringify([clientId, source, threadId, projectId, runId]))
        : undefined;
      const runs = hub.settings.get("incomingRuns");
      const prior = launchProjectId && runs.find((row) => row.launchProjectId === launchProjectId &&
        row.expiresAt > Date.now() && row.vmId === vm.id && row.environmentId === environmentId);
      const grant = prior && prior.requestedGrant ? hub.settings.get("inboundPeers").find((row) =>
        row.id === prior.requestedGrant && row.state === "active" && row.expiresAt > Date.now() &&
        row.access !== "read-only" && !row.targets.some((target) => target.vmId === vm.id)) : undefined;
      const pending = runs.filter((row) => row.expiresAt > Date.now() &&
        (row.launchProjectId !== launchProjectId || row.senderEnvironmentId !== source ||
          row.senderThreadId !== threadId || row.projectId !== projectId));
      const expiresAt = Date.now() + 15 * 60_000;
      hub.settings.set("incomingRuns", [...pending, {
        manager: clientId, vmId: vm.id, environmentId, projectId, launchProjectId, requestedGrant: grant?.id,
        senderEnvironmentId: source, senderThreadId: threadId, expiresAt,
      }]);
      return Response.json({ vmId: vm.id, provider, environmentId: hub.settings.get("bridgeId"),
        projectId: launchProjectId, expiresAt: new Date(expiresAt).toISOString(),
        extension: grant && { id: grant.id, access: grant.access, label: grant.label, environmentId } });
    } catch (error) {
      if (error instanceof CreationRequired && hub.settings.get("providers").includes(provider)) {
        return Response.json({ reason: "creation_required", error: error.message }, { status: 409 });
      }
      return Response.json({ error: "Could not prepare the incoming run. Check the project, provider and budget." }, { status: 409 });
    }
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
