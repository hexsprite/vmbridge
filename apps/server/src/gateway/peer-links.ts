import { providerIds } from "@vmbridge/contracts";
import { mayLink, ownVm } from "../placement.ts";
import { preparePeerRun } from "./peer-runs.ts";
import type { Backend } from "../vm/backend.ts";
import type { ToolCall } from "./agent-tools.ts";
import type { Hub } from "./hub.ts";
import { str, type LinkedTask, type Wire } from "./types.ts";

interface PeerName {
  environmentId: string;
  label: string;
}

export interface PeerRoutes {
  prepare(source: string, target: string, environmentId: string, code: string, access: string): Promise<{ url: string; ticket: string }>;
  local(): Promise<PeerName | undefined>;
  remove(source: string, environmentId: string): void;
  supported(source: string): boolean;
  /** Whether VM Bridge carries the VM's link to this environment, so it can ask there while the VM is away. */
  relays(source: string, environmentId: string): boolean;
  /** Whether the VM should wake for a task on a link `relays` carries: it ended, or only the VM can tell. Wakes nothing. */
  settled(source: string, task: LinkedTask): Promise<boolean>;
}

const read = new Set(["peerLinks.subscribeThread", "peerLinks.threadHistoryPage", "peerLinks.threadItem"]);
const methods = ["peerLinks.list", "peerLinks.names", "peerLinks.link", "peerLinks.unlink", "peerLinks.answerRequest", "peerLinks.pairClient", "peerLinks.pairLink", ...read];

const exit = (call: ToolCall, result: Wire) => call.client.send({ _tag: "Exit", requestId: call.id, exit: result });
const fail = (call: ToolCall, error: Wire) => exit(call, { _tag: "Failure", cause: [{ _tag: "Fail", error }] });

/** Each T3 server owns its own link credentials. Only names and routing information belong here. */
export class PeerLinks {
  constructor(private readonly hub: Hub, private readonly routes?: PeerRoutes) {}

  handlers() {
    return Object.fromEntries(methods.map((tag) => [tag, (call: ToolCall) => this.handle(call)]));
  }

  private async refresh(source: string, method: string, signal: AbortSignal) {
    const backend = this.hub.fleet.backend(source);
    if (!backend) return [];
    const { links } = await backend.call<{ links: PeerName[] }>(method, {}, 30_000, signal);
    signal.throwIfAborted();
    const saved = this.hub.settings.get("peerOwners");
    const previous = saved.filter((entry) => entry.source === source);
    const current = links.map(({ environmentId, label }) => ({
      source, environmentId, label, linkId: previous.find((entry) => entry.environmentId === environmentId)?.linkId,
    }));
    if (JSON.stringify(previous) !== JSON.stringify(current)) {
      const owners = [...saved.filter((entry) => entry.source !== source), ...current];
      // The management RPCs carry only one ID. Once two sources link the same destination,
      // keep distinct IDs even after one is removed so a stale unlink cannot hit the survivor.
      const seen = new Map<string, typeof owners[number]>();
      for (const row of owners) {
        const other = seen.get(row.environmentId);
        if (other) {
          other.linkId ??= crypto.randomUUID();
          row.linkId ??= crypto.randomUUID();
        }
        seen.set(row.environmentId, row);
      }
      this.hub.settings.set("peerOwners", owners);
      for (const entry of previous) {
        if (!current.some((row) => row.environmentId === entry.environmentId)) this.routes?.remove(source, entry.environmentId);
      }
    }
    return links;
  }

  private async list(method: string, signal: AbortSignal) {
    const sources = this.hub.fleet.connected();
    const replies = await Promise.all(sources.map((id) => this.refresh(id, method, signal).catch(() => [])));
    const owners = this.owners();
    if (method === "peerLinks.names") {
      // Deep links embedded in conversations always use the actual destination ID.
      const names = new Map<string, PeerName>();
      for (const { environmentId, label } of owners) {
        if (!names.has(environmentId)) names.set(environmentId, { environmentId, label });
      }
      return { links: [...names.values()] };
    }
    const links = replies.flatMap((rows, index) => {
      const source = sources[index]!;
      const vm = this.hub.store.vm(source);
      return rows.flatMap((link) => {
        const owner = owners.find((entry) => entry.source === source && entry.environmentId === link.environmentId);
        if (!owner) return [];
        return [owner.linkId
          ? { ...link, environmentId: owner.linkId, label: `${link.label} via ${vm?.name ?? source}` }
          : link];
      });
    });
    return { links };
  }

  private owners() {
    return this.hub.settings.get("peerOwners").filter(({ source }) => {
      const vm = this.hub.store.vm(source);
      return vm && vm.state !== "gone";
    });
  }

  private async resolve(call: ToolCall, signal: AbortSignal) {
    const { tag, payload } = call;
    if (tag === "peerLinks.answerRequest") {
      const source = this.hub.store.threadVm(String(payload.threadId));
      const answer = payload.answer as Wire;
      if (answer.type !== "use-existing") return { source, payload };
      const owner = this.owners().find((row) => row.linkId && row.linkId === answer.environmentId);
      if (!owner) return { source, payload };
      if (owner.source !== source) throw new Error();
      return { source, payload: { ...payload, answer: { ...answer, environmentId: owner.environmentId } } };
    }
    if (tag === "peerLinks.link") return { source: this.hub.homeVm(), payload };
    // A peer's thread ID can also exist on an unrelated VM. Only use the link's owner.
    const id = str(payload.environmentId);
    if (!id) throw new Error();
    const matches = () => this.owners().filter((row) => row.environmentId === id || row.linkId === id);
    let found = matches();
    if (!found.length) {
      await this.list("peerLinks.names", signal);
      found = matches();
    }
    if (found.length === 1 && found[0]!.linkId === id) {
      const { source, environmentId } = found[0]!;
      return { source, payload: { ...payload, environmentId } };
    }
    if (!found.length || found.some((row) => row.environmentId !== id)) throw new Error();
    if (!read.has(tag) && (found.length !== 1 || found[0]!.linkId)) throw new Error();
    // For a native thread URL, prefer a connected link. Choose once, without retrying a
    // refused read under another grant. The same ordering applies after a gateway restart.
    const live = new Set(this.hub.fleet.connected());
    found.sort((a, b) => Number(live.has(b.source)) - Number(live.has(a.source)) || a.source.localeCompare(b.source));
    return { source: found[0]!.source, payload };
  }

  /** A new billable VM requires a live agent card and an explicit confirmation from a link manager.
   * Reserve the card before yielding so a repeated click or reconnect never provisions twice. */
  private async provision(source: string, backend: Backend, call: ToolCall, signal: AbortSignal, selection: string, create: boolean) {
    const { threadId, turnItemId: itemId } = call.payload;
    const { item } = await backend.call<{ item: Wire | null }>("orchestration.getTurnItem", { threadId, itemId }, 15_000, signal);
    if (item?.type !== "link_request" || item.id !== itemId || item.linkStatus !== "pending" || !item.runId || !item.nodeId) throw new Error();
    signal.throwIfAborted();
    const authorized = () => call.client.open() && this.hub.managesLinks(call.client.clientId);
    if (!authorized()) throw new Error();
    if (selection !== "new") {
      const provider = providerIds.find((id) => id === selection);
      if ((!provider && selection !== "run") || typeof threadId !== "string" || typeof item.runId !== "string") throw new Error();
      const run = { source, threadId, runId: item.runId };
      return (await preparePeerRun(this.hub, run, provider, create, signal, authorized)).id;
    }
    const key = JSON.stringify([source, threadId, itemId]);
    const { settings, fleet, store } = this.hub;
    const projectId = str(this.hub.vmThreads(source).find((row) => row.id === threadId)?.projectId);
    const saved = projectId ? store.project(projectId) : undefined;
    const project = saved?.vms.some((row) => row.vmId === source) ? saved : undefined;
    // Before a VM is made that the link would then be refused to.
    if (!mayLink(store.vmOwn(source), ownVm(settings.get("repoRules"), project?.url))) throw new Error();
    const reservations = settings.get("provisionedLinks");
    if (reservations[key] === "pending") throw new Error();
    let target = reservations[key];
    if (!target) {
      settings.set("provisionedLinks", { ...reservations, [key]: "pending" });
      try {
        target = await fleet.createAny(project ?? null, { discardOnError: true, leaving: signal });
      } finally {
        const next = settings.get("provisionedLinks");
        if (target) next[key] = target;
        else delete next[key];
        settings.set("provisionedLinks", next);
      }
    }
    signal.throwIfAborted();
    if (project) await fleet.prepareLinkedProject(target, project.id);
    return target;
  }

  private async prepare(call: ToolCall, source: string, backend: Backend, signal: AbortSignal) {
    const { tag, payload } = call;
    const card = tag === "peerLinks.answerRequest";
    const input = card ? payload.answer as Wire : payload;
    if (card && input.type !== "link") return payload;
    if (!card && tag !== "peerLinks.link") return payload;
    const expected = str(card ? input.environmentId : input.expectedEnvironmentId);
    const address = str(card ? (input.urls as unknown[])?.[0] : input.url);
    const destination = /^https:\/\/([a-z0-9]+)\.vmbridge\.invalid\/?$/i.exec(address ?? "")?.[1]?.toLowerCase();
    const managed = destination === "local" ? undefined : destination;
    const manualLocal = destination === "local";
    const local = this.routes && (expected || manualLocal) ? await this.routes.local() : undefined;
    if (manualLocal && (!local || (expected && expected !== local.environmentId))) throw new Error();
    if (!managed && !manualLocal && (!local || local.environmentId !== expected || !this.routes?.supported(source))) return payload;
    if (!this.routes?.supported(source)) throw new Error();
    let target = "local";
    let environmentId = local?.environmentId;
    let code = str(input.pairingCode);
    const access = str(input.access);
    if (!code || !access || !["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"].includes(access)) throw new Error();
    if (managed) {
      if (expected || managed === source) throw new Error();
      const namedVm = /^[a-f0-9]{12}$/.test(managed);
      const canCreate = managed === "new" || providerIds.some((id) => id === managed);
      if (code === "CREATE" ? !canCreate : code !== "LINK" || managed === "new") throw new Error();
      if (!namedVm && !card) throw new Error();
      target = namedVm ? managed : await this.provision(source, backend, call, signal, managed, code === "CREATE");
      const vm = this.hub.store.vm(target);
      if (!vm || vm.state === "gone" || !mayLink(this.hub.store.vmOwn(source), vm.own)) throw new Error();
      signal.throwIfAborted();
      const peer = await this.hub.fleet.ensure(target);
      environmentId = str(this.hub.nativeConfig(target)?.environment?.environmentId);
      signal.throwIfAborted();
      const result = await peer.json<Wire>("/api/auth/pairing-token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "VM Bridge link", purpose: "peer-link", access }), signal,
      });
      if (result.purpose !== "peer-link" || result.access !== access) throw new Error();
      code = str(result.credential);
    }
    // This computer is not a VM of the repository kept separate either.
    if (!environmentId || !code || (!managed && this.hub.store.vmOwn(source)?.separate)) throw new Error();
    signal.throwIfAborted();
    // T3 rejects a picked machine at a loopback address. Our relay checks the picked ID itself
    // and redeems this short-lived ticket only on its private route, never on an alternate URL.
    const { url, ticket } = await this.routes.prepare(source, target, environmentId, code, access);
    return card
      ? { ...payload, answer: { type: "link", urls: [url], pairingCode: ticket, access } }
      : { url, pairingCode: ticket, access };
  }

  private async handle(call: ToolCall) {
    const { client, tag } = call;
    const list = tag === "peerLinks.list" || tag === "peerLinks.names";
    const allowed = () => tag === "peerLinks.names" || read.has(tag) || this.hub.managesLinks(client.clientId);
    if (!allowed()) return fail(call, { _tag: "EnvironmentAuthorizationError", message: "This device cannot manage environment links.", requiredScope: list ? "access:read" : "access:write" });
    const controller = new AbortController();
    const { signal } = controller;
    const key = String(call.id);
    let release = () => {};
    let stop = () => {};
    const finish = () => {
      client.cancels.delete(key);
      release();
    };
    client.cancels.set(key, () => {
      controller.abort();
      stop();
      finish();
    });
    try {
      if (list) {
        const value = await this.list(tag, signal);
        if (!signal.aborted && client.open()) exit(call, { _tag: "Success", value });
        return finish();
      }
      const { source, payload: routed } = await this.resolve(call, signal);
      if (!source || signal.aborted || !client.open()) throw new Error();
      release = this.hub.fleet.lease(source);
      const backend = await this.hub.fleet.ensure(source);
      if (signal.aborted || !client.open() || !allowed()) throw new Error();
      const request = await this.prepare({ ...call, payload: routed }, source, backend, signal);
      if (signal.aborted || !client.open() || !allowed()) throw new Error();
      stop = backend.request(tag, request, (frame) => {
        if (signal.aborted) return;
        if (client.open()) client.send({ ...frame, requestId: call.id });
        if (frame._tag !== "Exit") return;
        finish();
        if ((frame.exit as Wire)?._tag !== "Success") return;
        if (tag === "peerLinks.unlink") {
          this.routes?.remove(source, String(routed.environmentId));
          this.hub.settings.set("peerOwners", this.owners().filter((row) => row.source !== source || row.environmentId !== routed.environmentId));
        }
        if (!read.has(tag)) void this.refresh(source, "peerLinks.names", signal).catch(() => {});
      });
    } catch {
      if (signal.aborted) return;
      finish();
      if (!client.open()) return;
      if (tag === "peerLinks.answerRequest") return fail(call, { _tag: "PeerLinkRequestError", reason: "load_failed" });
      const message = "No unique, reachable VM for this link. Check the source VM and the target environment.";
      return fail(call, read.has(tag)
        ? { _tag: "PeerLinkThreadReadError", reason: "unreachable", label: null, message }
        : { _tag: "PeerLinkError", reason: "unreachable", message });
    }
  }
}
