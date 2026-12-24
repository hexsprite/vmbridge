import type { Budget } from "../budget.ts";
import type { Fleet } from "../fleet.ts";
import { providers, sizeOf } from "../providers/index.ts";
import type { Store, VmRow } from "../store.ts";
import { vmFactsPath } from "./vm-skill.ts";

/** Keeps `vm.json` on every awake VM current, for the skill that tells agents about their VM (see vm-skill.ts). */
export class VmFacts {
  /** What each awake VM's file holds. */
  private readonly written = new Map<string, string>();

  constructor(
    private readonly store: Store,
    private readonly budget: Pick<Budget, "status">,
    private readonly fleet: Fleet,
  ) {
    fleet.on("awake", (vmId) => void this.write(vmId));
    // It may wake from an older disk, so its file is written again then.
    fleet.on("offline", (vmId) => this.written.delete(vmId));
  }

  /** Writes the file on each awake VM where something in it changed. */
  async refresh() {
    await Promise.all(this.fleet.connected().map((vmId) => this.write(vmId)));
  }

  private facts(vm: VmRow) {
    const { monthlyUsd, spent } = this.budget.status();
    const { label, features, staysOn } = providers[vm.provider];
    return {
      name: vm.name,
      provider: label,
      size: vm.machine ?? sizeOf(vm.provider, vm.size).label,
      sleepsAfterIdleMinutes: this.fleet.idleMinutes(vm.provider),
      memorySurvivesSleep: features.keepsMemory,
      ...(staysOn && { usersOwnMachine: true }),
      // Whole dollars, so an awake VM's own cost does not change the file every minute.
      budget: monthlyUsd === null ? null : { monthlyUsd, leftUsd: Math.max(0, Math.floor(monthlyUsd - spent.amount)) },
    };
  }

  private async write(vmId: string) {
    const vm = this.store.vm(vmId);
    const box = this.fleet.box(vmId);
    if (!vm || !box) return;
    const text = `${JSON.stringify(this.facts(vm), null, 2)}\n`;
    if (this.written.get(vmId) === text) return;
    this.written.set(vmId, text);
    try {
      await box.files.write({ [vmFactsPath]: text }, { mode: 0o600 });
    } catch {
      // The next refresh tries again.
      if (this.written.get(vmId) === text) this.written.delete(vmId);
    }
  }
}
