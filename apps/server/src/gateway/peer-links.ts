import type { Backend } from "../vm/backend.ts";
import type { ToolCall } from "./agent-tools.ts";
import type { Hub } from "./hub.ts";
import { str, type Wire } from "./types.ts";

interface PeerName {
  environmentId: string;
  label: string;
}

export interface PeerRoutes {
  prepare(source: string, target: string, environmentId: string, code: string, access: string): Promise<{ url: string; ticket: string }>;
  local(): Promise<PeerName | undefined>;
  remove(source: string, environmentId: string): void;
  supported(source: string): boolean;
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
    const current = links.map(({ environmentId, label }) => ({ source, environmentId, label }));
    if (JSON.stringify(previous) !== JSON.stringify(current)) {
      this.hub.settings.set("peerOwners", [...saved.filter((entry) => entry.source !== source), ...current]);
      for (const entry of previous) {
        if (!current.some((row) => row.environmentId === entry.environmentId)) this.routes?.remove(source, entry.environmentId);
      }
    }
    return links;
  }

  private async list(method: string, signal: AbortSignal) {
    const sources = this.hub.fleet.connected();
    const replies = await Promise.all(sources.map((id) => this.refresh(id, method, signal).catch(() => [])));
    const links = new Map<string, PeerName>();
    for (const link of replies.flat()) if (!links.has(link.environmentId)) links.set(link.environmentId, link);
    if (method === "peerLinks.names") {
      for (const { source, environmentId, label } of this.owners()) {
        if (!links.has(environmentId) && !sources.includes(source)) links.set(environmentId, { environmentId, label });
      }
    }
    return { links: [...links.values()] };
  }

  private owners() {
    return this.hub.settings.get("peerOwners").filter(({ source }) => {
      const vm = this.hub.store.vm(source);
      return vm && vm.state !== "gone";
    });
  }

  private async source(call: ToolCall, signal: AbortSignal) {
    if (call.tag === "peerLinks.answerRequest") return this.hub.store.threadVm(String(call.payload.threadId));
    if (call.tag === "peerLinks.link") return this.hub.homeVm();
    // A thread read names the *peer's* thread. Routing by that thread could cross a link's access boundary.
    const matches = () => this.owners().filter((entry) => entry.environmentId === call.payload.environmentId);
    if (!matches().length) await this.list("peerLinks.names", signal);
    const found = matches();
    return found.length === 1 ? found[0]!.source : undefined;
  }

  /** A new billable VM requires a live agent card and an explicit confirmation from a link manager.
   * Reserve the card before yielding so a repeated click or reconnect never provisions twice. */
  private async provision(source: string, backend: Backend, payload: Wire, signal: AbortSignal) {
    const { threadId, turnItemId: itemId } = payload;
    const { item } = await backend.call<{ item: Wire | null }>("orchestration.getTurnItem", { threadId, itemId }, 15_000, signal);
    if (item?.type !== "link_request" || item.id !== itemId || item.linkStatus !== "pending" || !item.runId || !item.nodeId) throw new Error();
    signal.throwIfAborted();
    const key = JSON.stringify([source, threadId, itemId]);
    const { settings, fleet, store } = this.hub;
    const reservations = settings.get("provisionedLinks");
    if (reservations[key] === "pending") throw new Error();
    let target = reservations[key];
    if (!target) {
      settings.set("provisionedLinks", { ...reservations, [key]: "pending" });
      try {
        target = (await fleet.create({ discardOnError: true })).id;
      } finally {
        const next = settings.get("provisionedLinks");
        if (target) next[key] = target;
        else delete next[key];
        settings.set("provisionedLinks", next);
      }
    }
    signal.throwIfAborted();
    const projectId = str(this.hub.vmThreads(source).find((row) => row.id === threadId)?.projectId);
    if (projectId && store.project(projectId)?.vms.some((row) => row.vmId === source)) await fleet.prepareLinkedProject(target, projectId);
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
    const managed = /^https:\/\/([a-f0-9]{12}|new)\.vmbridge\.invalid\/?$/i.exec(address ?? "")?.[1]?.toLowerCase();
    const manualLocal = /^https:\/\/local\.vmbridge\.invalid\/?$/i.test(address ?? "");
    const local = this.routes && (expected || manualLocal) ? await this.routes.local() : undefined;
    if (manualLocal && (!local || (expected && expected !== local.environmentId))) throw new Error();
    if (!managed && !manualLocal && (!local || local.environmentId !== expected || !this.routes?.supported(source))) return payload;
    if (!this.routes?.supported(source)) throw new Error();
    let target = "local";
    let environmentId = local?.environmentId;
    let code = str(input.pairingCode);
    const access = str(input.access);
    if (!code || !access) throw new Error();
    if (managed) {
      if (expected || managed === source) throw new Error();
      if (managed === "new" && (!card || code !== "CREATE")) throw new Error();
      if (managed !== "new" && code !== "LINK") throw new Error();
      target = managed === "new" ? await this.provision(source, backend, payload, signal) : managed;
      const vm = this.hub.store.vm(target);
      if (!vm || vm.state === "gone") throw new Error();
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
    if (!environmentId || !code) throw new Error();
    signal.throwIfAborted();
    // T3 rejects a picked machine at a loopback address. Our relay checks the picked ID itself
    // and redeems this short-lived ticket only on its private route, never on an alternate URL.
    const { url, ticket } = await this.routes.prepare(source, target, environmentId, code, access);
    return card
      ? { ...payload, answer: { type: "link", urls: [url], pairingCode: ticket, access } }
      : { url, pairingCode: ticket, access };
  }

  private async handle(call: ToolCall) {
    const { client, tag, payload } = call;
    const list = tag === "peerLinks.list" || tag === "peerLinks.names";
    const allowed = () => list || read.has(tag) || this.hub.managesLinks(client.clientId);
    if (!allowed()) return fail(call, { _tag: "EnvironmentAuthorizationError", message: "This device cannot manage environment links.", requiredScope: "access:write" });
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
      const source = await this.source(call, signal);
      if (!source || signal.aborted || !client.open()) throw new Error();
      release = this.hub.fleet.lease(source);
      const backend = await this.hub.fleet.ensure(source);
      if (signal.aborted || !client.open() || !allowed()) throw new Error();
      const request = await this.prepare(call, source, backend, signal);
      if (signal.aborted || !client.open() || !allowed()) throw new Error();
      stop = backend.request(tag, request, (frame) => {
        if (signal.aborted) return;
        if (client.open()) client.send({ ...frame, requestId: call.id });
        if (frame._tag !== "Exit") return;
        finish();
        if ((frame.exit as Wire)?._tag !== "Success") return;
        if (tag === "peerLinks.unlink") {
          this.routes?.remove(source, String(payload.environmentId));
          this.hub.settings.set("peerOwners", this.owners().filter((row) => row.source !== source || row.environmentId !== payload.environmentId));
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
