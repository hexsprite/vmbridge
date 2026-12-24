import { useEffect, useRef, useState } from "react";
import type { VmInfo } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { useAction } from "@/hooks/use-action";
import { isAwake } from "@/lib/vm-status";
import { api } from "./api.ts";

/** What T3 printed on the VM, read when asked for, and a restart for when it misbehaves. */
export function VmT3({ vm, busy, onRestart }: { vm: VmInfo; busy: boolean; onRestart: () => void }) {
  // Undefined until asked for. Null: the VM is not running.
  const [log, setLog] = useState<string | null>();
  const read = useAction();
  const view = useRef<HTMLPreElement>(null);
  useEffect(() => {
    // The newest lines are what the user is after.
    if (view.current) view.current.scrollTop = view.current.scrollHeight;
  }, [log]);
  const load = () => void read.run(async () => setLog((await api<{ log: string | null }>(`/vms/${vm.id}/log`)).log));
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h3 className="flex-1 text-xs font-medium text-muted-foreground">T3 log</h3>
        <Button variant="outline" size="sm" disabled={read.busy} onClick={load}>
          {log === undefined ? "Show" : "Refresh"}
        </Button>
        {isAwake(vm) && (
          <Button variant="outline" size="sm" disabled={busy} onClick={onRestart}>
            Restart T3
          </Button>
        )}
      </div>
      {read.error && <p className="text-[13px] text-destructive">{read.error}</p>}
      {log && (
        <pre ref={view} tabIndex={0} aria-label="T3 log" className="max-h-80 overflow-y-auto rounded-lg border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap">
          {log}
        </pre>
      )}
      {log === "" && <p className="text-[13px] text-muted-foreground">T3 has printed nothing since it started.</p>}
      {log === null && <p className="text-[13px] text-muted-foreground">This VM is not running, so its log cannot be read.</p>}
    </section>
  );
}
