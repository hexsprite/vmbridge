import type { Backend } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import type { RpcClient } from "./rpc.ts";
import type { Wire } from "./types.ts";

type Profile = { id: string; name: string; kind: "persistent" | "incognito" };
type Report = { profiles: Profile[]; defaultProfileId: string; recordingFrameRate?: 30 | 60 };

const maxProfiles = 24;
const profileId = (id: unknown): id is string => typeof id === "string" && id.trim().length <= 64 && id.trim().length > 0 && !/\p{Cc}/u.test(id);

/** Check what we keep and replay. An invalid report must not break every VM's RPC connection. */
function readReport(input: Wire): Report {
  const { profiles, defaultProfileId = "default", recordingFrameRate } = input;
  if (
    !Array.isArray(profiles) ||
    profiles.length > maxProfiles ||
    !profileId(defaultProfileId) ||
    (recordingFrameRate !== undefined && recordingFrameRate !== 30 && recordingFrameRate !== 60)
  ) {
    throw new Error("Invalid browser profile report.");
  }
  return {
    profiles: profiles.map((profile: Wire) => {
      const { id, name, kind } = profile ?? {};
      if (!profileId(id) || typeof name !== "string" || !name.trim() || name.trim().length > 48 || (kind !== "persistent" && kind !== "incognito")) {
        throw new Error("Invalid browser profile.");
      }
      return { id: id.trim(), name: name.trim(), kind };
    }),
    defaultProfileId: defaultProfileId.trim(),
    recordingFrameRate,
  };
}

/** T3 combines catalogs per socket. Only a union larger than one report needs extra sockets. */
export class PreviewProfiles {
  private readonly reports = new Map<RpcClient["cancels"], Report>();
  private latest?: Report;

  private readonly extra = new WeakMap<Backend, Backend[]>();
  private readonly sending = new WeakMap<Backend, Promise<void>>();
  private readonly clearing = new WeakMap<Backend, Map<string, Promise<void>>>();

  constructor(private readonly hub: Hub) {}

  private catalog() {
    if (!this.latest) {
      const row = this.hub.store.db.one<{ value: string }>("SELECT value FROM settings WHERE key = 'previewCatalog'");
      if (row) this.latest = JSON.parse(row.value);
    }
    return this.latest;
  }

  report(socket: RpcClient["cancels"], input: Wire) {
    const report = readReport(input);
    this.reports.delete(socket);
    this.reports.set(socket, report);
    return this.publish(true, report.recordingFrameRate);
  }

  disconnect(socket: RpcClient["cancels"]) {
    // T3 retains the last catalog and recording rate when its last client leaves.
    if (this.reports.delete(socket) && this.reports.size) void this.publish(false).catch(() => {});
  }

  private async publish(save: boolean, rate?: 30 | 60) {
    const reports = [...this.reports.values()];
    const profiles = new Map<string, Profile>();
    for (const report of reports) {
      for (const profile of report.profiles) {
        profiles.delete(profile.id);
        profiles.set(profile.id, profile);
      }
    }
    this.latest = {
      profiles: [...profiles.values()],
      defaultProfileId: reports.at(-1)!.defaultProfileId,
      recordingFrameRate: rate ?? this.catalog()?.recordingFrameRate,
    };
    // Like T3, save on reports only. Socket shutdown order must not shrink the recovered catalog.
    if (save) this.hub.store.db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('previewCatalog', ?)", JSON.stringify(this.latest));
    await Promise.all(this.hub.fleet.connected().map((id) => this.send(this.hub.fleet.backend(id))));
  }

  async send(backend?: Backend) {
    if (!backend) return;
    // A clear may have arrived between the pre-connect pass and the fleet's awake event.
    if (this.hub.settings.get("previewClears").some((item) => item.vmId === backend.vmId)) {
      await this.clearPending(backend.vmId, backend);
    }
    const catalog = this.catalog();
    if (!catalog) return;
    const previous = this.sending.get(backend);
    const send = () => this.sync(backend, catalog);
    const pending = previous ? previous.then(send, send) : send();
    this.sending.set(backend, pending);
    try {
      await pending;
    } finally {
      if (this.sending.get(backend) === pending) this.sending.delete(backend);
    }
  }

  private async sync(backend: Backend, catalog: Report) {
    if (catalog !== this.latest) return;
    const extra = this.extra.get(backend) ?? [];
    this.extra.set(backend, extra);
    const needed = Math.max(0, Math.ceil(catalog.profiles.length / maxProfiles) - 1);
    for (const socket of extra.splice(needed)) await socket.close();
    for (let i = 0; i < needed; i++) {
      let socket = extra[i];
      if (!socket?.open) {
        socket = await backend.connectViewer();
        extra[i] = socket;
        socket.onClose = () => {
          if (backend.open) void this.send(backend).catch(() => {});
        };
      }
      await socket.call("preview.reportProfiles", {
        ...catalog, profiles: catalog.profiles.slice(i * maxProfiles, (i + 1) * maxProfiles),
      }, 10_000);
    }
    // The main socket reports last so its default and recording rate win.
    await backend.call("preview.reportProfiles", { ...catalog, profiles: catalog.profiles.slice(needed * maxProfiles) }, 10_000);
  }

  /** Record the intent before sending. A disconnect, process exit or failed RPC must leave it retryable. */
  async clear(id: unknown) {
    if (!profileId(id)) throw new Error("Invalid browser profile ID.");
    const profile = id.trim();
    const pending = this.hub.settings.get("previewClears");
    const machines = this.hub.store.vms().filter((vm) => vm.state !== "gone");
    for (const vm of machines) {
      if (!pending.some((item) => item.vmId === vm.id && item.profileId === profile)) {
        pending.push({ vmId: vm.id, profileId: profile });
      }
    }
    this.hub.settings.set("previewClears", pending);
    const results = await Promise.allSettled(machines.map(async (vm) => {
      const backend = this.hub.fleet.backend(vm.id);
      if (!backend) return;
      const release = this.hub.fleet.lease(vm.id);
      try {
        await this.clearOne(vm.id, backend, profile);
      } finally {
        release();
      }
    }));
    return results.every((result) => result.status === "fulfilled");
  }

  private clearOne(vmId: string, backend: Backend, profileId: string) {
    const calls = this.clearing.get(backend) ?? new Map<string, Promise<void>>();
    this.clearing.set(backend, calls);
    const running = calls.get(profileId);
    if (running) return running;
    const sent = backend.call("preview.clearProfile", { profileId })
      .then(() => this.forget(vmId, profileId))
      .finally(() => calls.delete(profileId));
    calls.set(profileId, sent);
    return sent;
  }

  /** Before the VM accepts new work, remove data the user cleared while it slept. */
  async clearPending(vmId: string, backend: Backend) {
    const pending = this.hub.settings.get("previewClears");
    for (const item of pending) {
      if (item.vmId !== vmId) continue;
      try {
        await this.clearOne(vmId, backend, item.profileId);
      } catch {
        // Keep it queued without blocking access to the VM's projects on an older T3.
        this.hub.traffic.record({ kind: "system", operation: "preview.clearProfile", vmId, status: "error", reason: "Retrying when the VM reconnects" });
      }
    }
  }

  forget(vmId: string, profile?: string) {
    const pending = this.hub.settings.get("previewClears");
    const keep = pending.filter((item) => item.vmId !== vmId || (profile !== undefined && item.profileId !== profile));
    if (keep.length !== pending.length) this.hub.settings.set("previewClears", keep);
  }
}
