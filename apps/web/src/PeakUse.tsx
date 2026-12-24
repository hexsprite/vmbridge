import type { ProjectInfo, VmInfo, VmPeak } from "@vmbridge/contracts";
import { vmTitle } from "@/lib/vm-status";
import { ProviderLogo } from "./brand.tsx";

const share = ({ memory }: VmPeak) => (memory ? memory.used / memory.total : 0);

/** The highest memory and CPU use of VMs over the last week, to judge whether their size fits. */
export function PeakUse({ vms, projects }: { vms: VmInfo[]; projects: ProjectInfo[] }) {
  const rows = vms.flatMap((vm) => (vm.peak ? [{ vm, peak: vm.peak }] : [])).sort((a, b) => share(b.peak) - share(a.peak));
  if (rows.length === 0) return null;
  return (
    <div className="mt-1 flex flex-col gap-2 rounded-lg border p-3 text-xs">
      <span className="text-muted-foreground">Highest use in the last 7 days</span>
      <ul className="flex max-h-48 flex-col gap-2 overflow-y-auto">
        {rows.map(({ vm, peak }) => (
          <li key={vm.id} className="flex items-center gap-2">
            <ProviderLogo id={vm.provider} className="size-4 shrink-0 rounded" />
            <span className="min-w-0 flex-1 truncate">{vmTitle(vm, projects)}</span>
            <span className="shrink-0 tabular-nums">{describe(peak)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function describe({ memory, cpu }: VmPeak) {
  const parts = [];
  // A machine sees a little less memory than its size names, such as 7.8 of 8 GB.
  if (memory) parts.push(`${(memory.used / 2 ** 30).toFixed(1)} of ${Math.round(memory.total / 2 ** 30)} GB`);
  if (cpu !== null) parts.push(`${Math.round(cpu * 100)}% CPU`);
  return parts.join(", ");
}
