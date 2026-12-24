import { memo, useEffect, useState } from "react";
import type { StartPart, StartStep, VmInfo, VmStart } from "@vmbridge/contracts";
import { cn } from "@/lib/utils";
import { ago, api, duration, useTick } from "./api.ts";

/** In the order a start goes through them, so each keeps its place and color in every bar. */
const parts: { id: StartPart; label: (vm: VmInfo) => string; color: string }[] = [
  { id: "provider", label: (vm) => vm.providerLabel, color: "bg-sky-500" },
  { id: "vm", label: () => "VM setup", color: "bg-[#c2578f]" },
  { id: "t3", label: () => "T3", color: "bg-primary" },
];

const kinds: Record<VmStart["kind"], string> = { create: "Create", start: "First start", wake: "Wake" };

const timeIn = (steps: StartStep[], part: StartPart) => steps.reduce((total, step) => total + (step.part === part ? step.ms : 0), 0);

/** The VM's last ten creates and wakes, one bar each, split by what it waited for. A click lists a bar's steps. */
export const RecentStarts = memo(function RecentStarts({ vm }: { vm: VmInfo }) {
  const now = useTick(30_000);
  const [starts, setStarts] = useState<VmStart[]>([]);
  // Read again once a start ends, which changes the state.
  useEffect(() => {
    let current = true;
    void api<VmStart[]>(`/vms/${vm.id}/starts`).then(
      (next) => current && setStarts(next),
      () => {},
    );
    return () => void (current = false);
  }, [vm.id, vm.state]);
  if (starts.length === 0) return null;
  // A failed start often lasts as long as a time limit, which would leave the others too short to read. One longer than
  // every start that worked fades out at the edge instead.
  const worked = starts.filter((start) => start.error === null);
  const longest = Math.max(...(worked.length > 0 ? worked : starts).map((start) => start.durationMs));

  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-xs font-medium text-muted-foreground">Recent starts</h3>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {parts.map((part) => (
          <span key={part.id} className="flex items-center gap-1.5">
            <span className={cn("size-2 rounded-sm", part.color)} />
            {part.label(vm)}
          </span>
        ))}
      </div>
      <ul className="flex flex-col text-xs">
        {starts.map((start) => (
          <li key={`${start.at}-${start.kind}`}>
            <details>
              <summary className="-mx-1.5 grid cursor-pointer list-none grid-cols-[7.5rem_1fr_3.5rem] items-center gap-x-3 rounded-md px-1.5 py-1 hover:bg-muted [&::-webkit-details-marker]:hidden">
                <span className="truncate">
                  {kinds[start.kind]} <span className="text-muted-foreground">{ago(start.at, now)}</span>
                </span>
                <span
                  className={cn("flex h-2 gap-[2px] overflow-hidden rounded-sm", start.durationMs > longest && "mask-r-from-80%")}
                  style={{ width: `${Math.min(1, start.durationMs / longest) * 100}%`, minWidth: 4 }}
                >
                  {start.steps.length === 0 && <span className="flex-1 bg-faint" />}
                  {parts.map((part) => {
                    const ms = timeIn(start.steps, part.id);
                    return ms > 0 && <span key={part.id} className={part.color} style={{ flexGrow: ms }} />;
                  })}
                </span>
                <span className="text-right font-mono tabular-nums">{duration(start.durationMs)}</span>
                {start.error !== null && (
                  <span className="col-span-full break-words text-destructive">
                    Failed{start.steps.length > 0 && ` at "${start.steps.at(-1)!.name}"`}: {start.error}
                  </span>
                )}
              </summary>
              <dl className="mb-1.5 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 py-1 pl-3 text-muted-foreground">
                {start.steps.map((step, index) => (
                  <div key={index} className="contents">
                    <dt className="break-words">{step.name}</dt>
                    <dd className="text-right font-mono tabular-nums">{duration(step.ms)}</dd>
                  </div>
                ))}
              </dl>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
});
