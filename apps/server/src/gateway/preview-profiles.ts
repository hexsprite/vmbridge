import type { Backend } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import type { RpcClient } from "./rpc.ts";
import type { Wire } from "./types.ts";

type Profile = { id: string; name: string; kind: "persistent" | "incognito" };
type Report = { profiles: Profile[]; defaultProfileId: string; recordingFrameRate?: 30 | 60 };

const maxProfiles = 24;
const profileId = (id: unknown): id is string => typeof id === "string" && id.length <= 64 && id.trim().length > 0 && !/\p{Cc}/u.test(id);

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
      if (!profileId(id) || typeof name !== "string" || !name.trim() || name.length > 48 || (kind !== "persistent" && kind !== "incognito")) {
        throw new Error("Invalid browser profile.");
      }
      return { id: id.trim(), name: name.trim(), kind };
    }),
    defaultProfileId: defaultProfileId.trim(),
    recordingFrameRate,
  };
}

/** T3 sees one connection per VM. Combine the reports of the sockets sharing it, as T3 does for direct clients. */
export class PreviewProfiles {
  private readonly reports = new Map<RpcClient["cancels"], Report>();
  private latest?: Report;

  constructor(private readonly hub: Hub) {}

  report(socket: RpcClient["cancels"], input: Wire) {
    const report = readReport(input);
    this.reports.delete(socket);
    this.reports.set(socket, report);
    return this.publish(report.recordingFrameRate);
  }

  disconnect(socket: RpcClient["cancels"]) {
    // T3 retains the last catalog and recording rate when its last client leaves.
    if (this.reports.delete(socket) && this.reports.size) void this.publish().catch(() => {});
  }

  private async publish(rate?: 30 | 60) {
    const reports = [...this.reports.values()];
    const profiles = new Map<string, Profile>();
    for (const report of reports) {
      for (const profile of report.profiles) {
        profiles.delete(profile.id);
        profiles.set(profile.id, profile);
      }
    }
    // A single upstream report is limited to 24 profiles. Prefer the latest client's entries.
    this.latest = {
      profiles: [...profiles.values()].slice(-maxProfiles),
      defaultProfileId: reports.at(-1)!.defaultProfileId,
      recordingFrameRate: rate ?? this.latest?.recordingFrameRate,
    };
    await Promise.all(this.hub.fleet.connected().map((id) => this.send(this.hub.fleet.backend(id))));
  }

  async send(backend?: Backend) {
    if (backend && this.latest) await backend.call("preview.reportProfiles", this.latest, 10_000);
  }

  /** Queue only for machines that already existed when the user cleared the profile. Never wake one for it. */
  async clear(id: unknown) {
    if (!profileId(id)) throw new Error("Invalid browser profile ID.");
    const profile = id.trim();
    const pending = this.hub.settings.get("previewClears");
    const calls: Promise<unknown>[] = [];
    for (const vm of this.hub.store.vms()) {
      if (vm.state === "gone") continue;
      const backend = this.hub.fleet.backend(vm.id);
      if (backend) {
        const release = this.hub.fleet.lease(vm.id);
        calls.push(
          backend
            .call("preview.clearProfile", { profileId: profile })
            .then(() => this.forget(vm.id, profile))
            .finally(release),
        );
      } else if (!pending.some((item) => item.vmId === vm.id && item.profileId === profile)) {
        pending.push({ vmId: vm.id, profileId: profile });
      }
    }
    this.hub.settings.set("previewClears", pending);
    const results = await Promise.allSettled(calls);
    return results.every((result) => result.status === "fulfilled");
  }

  /** Before the VM accepts new work, remove data the user cleared while it slept. */
  async clearPending(vmId: string, backend: Backend) {
    const pending = this.hub.settings.get("previewClears");
    for (const item of pending) {
      if (item.vmId !== vmId) continue;
      try {
        await backend.call("preview.clearProfile", { profileId: item.profileId });
        this.forget(vmId, item.profileId);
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
