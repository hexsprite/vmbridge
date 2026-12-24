import { useEffect, useState } from "react";
import type { VmInfo } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { isAwake } from "@/lib/vm-status";
import { api } from "./api.ts";

/** Links to what listens on the VM, such as a dev server an agent started. Looked up as a turn starts and ends. */
export function VmPorts({ vm }: { vm: VmInfo }) {
  const [found, setFound] = useState<{ ports: number[]; openable: boolean } | null>(null);
  const awake = isAwake(vm);
  useEffect(() => {
    let current = true;
    if (!awake) setFound(null);
    else void api<{ ports: number[]; openable: boolean }>(`/vms/${vm.id}/ports`).then((next) => current && setFound(next), () => {});
    return () => void (current = false);
  }, [vm.id, vm.state, awake]);
  if (!found?.ports.length) return null;
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-xs font-medium text-muted-foreground">Open ports</h3>
      <div className="flex flex-wrap gap-2">
        {found.ports.map((port) =>
          found.openable ? (
            <Button key={port} variant="outline" size="sm" className="font-mono" asChild>
              {/* The page comes from the VM, so it gets no hold of this one. */}
              <a href={`/admin/api/vms/${vm.id}/ports/${port}`} target="_blank" rel="noopener noreferrer">
                {port}
              </a>
            </Button>
          ) : (
            <span key={port} className="rounded-md border px-2.5 py-1 font-mono text-xs">
              {port}
            </span>
          ),
        )}
      </div>
      {!found.openable && (
        <p className="text-[13px] text-muted-foreground">
          To open them, use this dashboard at its <code className="font-mono text-xs">localhost</code> address, or set <code className="font-mono text-xs">VMBRIDGE_OPENCODE_DOMAIN</code>.
        </p>
      )}
    </section>
  );
}
