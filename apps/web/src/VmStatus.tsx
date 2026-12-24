import type { VmCost, VmInfo } from "@vmbridge/contracts";
import { vmStatus, type VmStatus } from "@/lib/vm-status";
import { cn } from "@/lib/utils";
import { useTick } from "./api.ts";
import { money } from "./Costs.tsx";
import { useChanges } from "./motion.tsx";

const looks: Record<VmStatus["kind"], { dot: string; text: string }> = {
  "needs-you": { dot: "bg-warning", text: "text-warning" },
  failed: { dot: "bg-destructive", text: "text-destructive" },
  working: { dot: "bg-success", text: "text-foreground" },
  idle: { dot: "bg-success", text: "text-foreground" },
  starting: { dot: "bg-primary", text: "text-violet-400" },
  asleep: { dot: "bg-faint", text: "text-muted-foreground" },
};

/** What a VM cost this month, or "Unknown" rather than $0 when none of its time has a known price. */
export const monthCost = ({ month }: VmCost) => (month.partial && month.amount < 0.005 ? "Unknown" : money(month));

export function StatusDot({ dot, text, className, children }: { dot: string; text: string; className?: string; children: string }) {
  // New words slide in with a new state, and not each time the minutes in them count up.
  const changes = useChanges(dot);
  return (
    <span className={cn("flex min-w-0 items-center gap-2 text-[13px] transition-colors duration-300", text, className)}>
      <span className={cn("size-2 shrink-0 rounded-full transition-colors duration-300", dot)} />
      <span key={changes} className={cn("truncate", changes > 0 && "swap")}>
        {children}
      </span>
    </span>
  );
}

/** Why the VM is in its state. Its minutes count up here, so nothing around it renders for them. */
export function VmStatusLabel({ vm, className }: { vm: VmInfo; className?: string }) {
  useTick(10_000);
  // Read now rather than at the last tick, which can be older than what `vm` says just happened.
  const { kind, label } = vmStatus(vm, Date.now());
  return (
    <StatusDot {...looks[kind]} className={className}>
      {label}
    </StatusDot>
  );
}
