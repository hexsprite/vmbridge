import { hashToken } from "../auth/tokens.ts";
import type { Backend } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import { type LocalServers, loopbackPort, withPort } from "./local-servers.ts";
import { str, type Wire } from "./types.ts";

/** T3 keys its tabs by (threadId, tabId). Give the other VM a private preview namespace,
 * never a real thread, even when it happens to know a thread by the same name. */
export interface Visit {
  threadId: string;
  owner: string;
  vmId: string;
  remote: string;
  tabs: string[];
}

interface Destination {
  vmId: string;
  backend: Backend;
  threadId: string;
  visit?: Visit;
}

const prefix = "vmb_";
const publicTab = (visit: Visit, id: string) => prefix + hashToken(JSON.stringify([visit.remote, id]));
const validId = (id: unknown): id is string => typeof id === "string" && !!id && id === id.trim() && !id.includes("\0");
const unavailable = () => new Error("This preview is no longer available.");
const unavailableServer = () => new Error("The mapped server is no longer available. Refresh the local server list.");

/** A single epoch for the fleet. A list takes its revision before sending any reads, so it
 * cannot overwrite an event delivered while a slower VM was still answering. */
export class PreviewTabs {
  private readonly serverEpoch = crypto.randomUUID();
  private revision = 0;
  private saved?: Visit[];
  private readonly opening = new Map<Visit, number>();

  constructor(private readonly hub: Hub, private readonly servers: LocalServers) {}

  private get visits(): Visit[] {
    if (this.saved) return this.saved;
    const row = this.hub.store.db.one<{ value: string }>("SELECT value FROM settings WHERE key = 'previewVisits'");
    this.saved = row ? JSON.parse(row.value) as Visit[] : [];
    return this.saved;
  }

  private save() {
    // Only routing metadata survives a bridge restart. T3 remains authoritative for tab contents.
    this.hub.store.db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('previewVisits', ?)", JSON.stringify(this.visits));
  }

  private remember(visit: Visit, tabId: string) {
    if (visit.tabs.includes(tabId)) return;
    this.revision++;
    visit.tabs.push(tabId);
    this.save();
  }

  closed(visit: Visit, ids: string[]) {
    const remaining = visit.tabs.filter((id) => !ids.includes(id));
    if (remaining.length === visit.tabs.length) return;
    visit.tabs = remaining;
    this.revision++;
    this.save();
  }

  private current(visit: Visit) {
    return this.hub.canOperateLocalServers() && this.hub.store.threadVm(visit.threadId) === visit.owner &&
      !this.hub.store.threadVm(visit.remote);
  }

  active({ vmId, backend, threadId, visit }: Destination) {
    if (this.hub.fleet.backend(vmId) !== backend) return false;
    return visit ? this.current(visit) : this.hub.store.threadVm(threadId) === vmId;
  }

  private destination(visit: Visit): Destination | undefined {
    const backend = this.hub.fleet.backend(visit.vmId);
    if (backend && this.current(visit)) return { vmId: visit.vmId, threadId: visit.remote, backend, visit };
  }

  /** Resolve only tabs that T3 actually returned in this thread's private namespace. */
  private location(threadId: unknown, tabId: unknown) {
    if (!validId(threadId) || (tabId !== undefined && (!validId(tabId) || tabId.length > 128))) return;
    const owner = this.hub.store.threadVm(threadId);
    if (!owner || this.visits.some((visit) => visit.remote === threadId)) return;
    if (tabId?.startsWith(prefix)) {
      for (const visit of this.visits) {
        if (visit.threadId !== threadId || visit.owner !== owner) continue;
        const native = visit.tabs.find((id) => publicTab(visit, id) === tabId);
        if (!native) continue;
        if (this.current(visit)) return { vmId: visit.vmId, threadId: visit.remote, tabId: native, visit };
      }
      return;
    }
    return { vmId: owner, threadId, tabId, visit: undefined };
  }

  resolve(threadId: unknown, tabId: unknown) {
    const target = this.location(threadId, tabId);
    if (!target) return;
    const backend = this.hub.fleet.backend(target.vmId);
    if (backend) return { ...target, backend };
  }

  /** A dropped RPC link puts the VM in starting before emitting offline. 4404 would
   * make a T3 viewer discard a live tab instead of retrying the media connection. */
  reconnecting(threadId: unknown, tabId: unknown) {
    const target = this.location(threadId, tabId);
    return target && this.hub.store.vmState(target.vmId) === "starting";
  }

  private destinations(threadId: string) {
    const owner = this.resolve(threadId, undefined);
    const result: Destination[] = owner ? [owner] : [];
    for (const visit of this.visits) {
      if (visit.threadId !== threadId) continue;
      const target = this.destination(visit);
      if (target) result.push(target);
    }
    return result;
  }

  private snapshot(target: Destination, value: Wire): Wire {
    const { visit, vmId, threadId } = target;
    if (value.threadId !== threadId || !validId(value.tabId) || value.tabId.length > 128) throw unavailable();
    if (visit && value.runtime !== "server") throw unavailable();
    const shown = this.servers.preview(vmId, value);
    if (!visit) return shown;
    return {
      ...shown, threadId: visit.threadId, tabId: publicTab(visit, value.tabId),
      ...(typeof value.openerTabId === "string" ? { openerTabId: publicTab(visit, value.openerTabId) } : {}),
    };
  }

  event(vmId: string, event: Wire) {
    if (!validId(event.threadId) || !validId(event.tabId) || event.tabId.length > 128) return;
    const visit = this.visits.find((item) => item.remote === event.threadId);
    if (visit ? visit.vmId !== vmId || !this.current(visit) : this.hub.store.threadVm(event.threadId) !== vmId) return;
    const backend = this.hub.fleet.backend(vmId);
    if (!backend) return;
    const snapshot = event.snapshot as Wire | undefined;
    if (snapshot && visit && snapshot.runtime !== "server") return;
    if (snapshot && (snapshot.threadId !== event.threadId || snapshot.tabId !== event.tabId)) return;
    // Each subscribed client receives its own copy of a close, possibly after the RPC reply.
    if (visit && event.type === "closed") {
      this.closed(visit, [event.tabId]);
    } else if (visit && !visit.tabs.includes(event.tabId)) {
      if (event.type !== "opened" || !snapshot || (!this.opening.has(visit) && !visit.tabs.includes(String(snapshot.openerTabId)))) return;
      this.remember(visit, event.tabId);
    }
    const shown = snapshot
      ? { ...event, snapshot: this.snapshot({ vmId, backend, threadId: event.threadId, visit }, snapshot) }
      : this.servers.preview(vmId, event);
    return {
      ...shown, serverEpoch: this.serverEpoch, revision: ++this.revision,
      ...(visit ? { threadId: visit.threadId, tabId: publicTab(visit, event.tabId) } : {}),
    };
  }

  async list(threadId: string, signal: AbortSignal) {
    const revision = this.revision;
    const lists = await Promise.all(this.destinations(threadId).map(async (target) => {
      const { backend, vmId, visit } = target;
      const result = await backend.call<{ sessions: Wire[] }>("preview.list", { threadId: target.threadId }, 10_000, signal);
      if (!this.active(target)) return [];
      const sessions = result.sessions.filter((row) =>
        row.threadId === target.threadId && validId(row.tabId) && row.tabId.length <= 128 && (!visit || row.runtime === "server"));
      if (visit && this.visits.includes(visit) && !this.opening.has(visit) && revision === this.revision) {
        const ids = sessions.map((row) => String(row.tabId));
        if (!ids.length) this.visits.splice(this.visits.indexOf(visit), 1);
        if (!ids.length || JSON.stringify(ids) !== JSON.stringify(visit.tabs)) {
          visit.tabs = ids;
          this.save();
        }
      }
      return sessions.map((row) => this.hub.out(this.snapshot(target, row), vmId) as Wire);
    }));
    const sessions = lists.flat().sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
    return { sessions, serverEpoch: this.serverEpoch, revision };
  }

  async closeAll(threadId: string, signal: AbortSignal) {
    await Promise.all(this.destinations(threadId).map(async ({ backend, threadId, visit }) => {
      // Native close-all excludes tabs opened while unloading.
      const ids = visit?.tabs.slice();
      await backend.call("preview.close", { threadId }, 10_000, signal);
      if (visit && ids) this.closed(visit, ids);
    }));
    return null;
  }

  async open(owner: string, payload: Wire, signal: AbortSignal) {
    const { threadId } = payload;
    if (!validId(threadId)) throw unavailable();
    const url = str(payload.url)?.trim();
    if (!url || url.length > 2048) throw new Error("Invalid preview URL.");
    const port = loopbackPort(url);
    const binding = port === null ? undefined : this.servers.binding(port);
    if (!binding || binding.vmId === owner || port === null) return;
    if (!this.hub.canOperateLocalServers()) throw unavailableServer();
    const target = await this.servers.target(port);
    signal.throwIfAborted();
    if (!target || target.vmId !== binding.vmId || target.vmPort !== binding.vmPort ||
      !this.hub.canOperateLocalServers() || this.hub.store.threadVm(threadId) !== owner || !this.hub.fleet.backend(owner)) throw unavailableServer();
    const { vmId, backend } = target;
    const mapped = port === target.vmPort ? url : withPort(url, target.vmPort);
    if (mapped.length > 2048 || loopbackPort(mapped) !== target.vmPort) throw unavailableServer();
    let visit = this.visits.find((item) => item.threadId === threadId && item.owner === owner && item.vmId === vmId);
    if (!visit) {
      visit = { threadId, owner, vmId, remote: crypto.randomUUID(), tabs: [] };
      this.visits.push(visit);
    }
    if (!this.current(visit) || this.hub.fleet.backend(vmId) !== backend) throw unavailable();
    return { backend, vmId, threadId: visit.remote, visit, url: mapped };
  }

  begin(visit: Visit) {
    this.opening.set(visit, (this.opening.get(visit) ?? 0) + 1);
    return () => {
      const remaining = (this.opening.get(visit) ?? 1) - 1;
      if (remaining) this.opening.set(visit, remaining);
      else this.opening.delete(visit);
    };
  }

  reply(target: Destination, value: Wire) {
    if (!this.active(target)) throw unavailable();
    const shown = this.snapshot(target, value);
    if (target.visit) this.remember(target.visit, String(value.tabId));
    return shown;
  }

  failure(visit: Visit, exit: Wire, payload: Wire) {
    if (!Array.isArray(exit.cause)) throw unavailable();
    const cause = exit.cause.map((item: Wire) => {
      const error = item.error as Wire | undefined;
      if (!error || (error._tag !== "PreviewSessionLookupError" && error._tag !== "PreviewControlRequiredError")) return item;
      return { ...item, error: { ...error, ...(error.threadId ? { threadId: visit.threadId } : {}), tabId: payload.tabId } };
    });
    return { ...exit, cause };
  }

  popup(visit: Visit, tabId: string) {
    this.remember(visit, tabId);
    return publicTab(visit, tabId);
  }
}
