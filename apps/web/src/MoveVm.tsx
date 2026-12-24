// "Move to another provider": the dialog that starts it, and what a VM's details show of it (see the server's moves.ts).
import { useEffect, useState } from "react";
import type { MoveStep, Overview, ProviderId, VmInfo, VmMove, VmSize } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAction } from "@/hooks/use-action";
import { canMove, moving, vmTitle } from "@/lib/vm-status";
import { cn } from "@/lib/utils";
import { api } from "./api.ts";
import { ProviderLogo } from "./brand.tsx";
import { SizeOption } from "./price.tsx";

const openers = new Set<(vmId: string) => void>();
/** Opens the dialog for a VM, from any menu or button. */
export const openMove = (vmId: string) => openers.forEach((open) => open(vmId));

/** Mounted once. It waits for `openMove`. */
export function MoveDialog({ overview }: { overview: Overview }) {
  const [asked, setAsked] = useState<{ vmId: string; open: boolean } | null>(null);
  useEffect(() => {
    const open = (vmId: string) => setAsked({ vmId, open: true });
    openers.add(open);
    return () => void openers.delete(open);
  }, []);
  const vm = overview.vms.find((entry) => entry.id === asked?.vmId);
  const close = () => setAsked((current) => current && { ...current, open: false });
  return (
    <Dialog open={Boolean(asked?.open && vm)} onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-h-[calc(100%-2rem)] overflow-y-auto sm:max-w-md">{vm && <MoveForm key={vm.id} vm={vm} overview={overview} onClose={close} />}</DialogContent>
    </Dialog>
  );
}

function MoveForm({ vm, overview, onClose }: { vm: VmInfo; overview: Overview; onClose: () => void }) {
  const action = useAction();
  const others = overview.providers.filter((entry) => entry.id !== vm.provider);
  const ready = others.filter((entry) => entry.setup.state !== "building");
  const [provider, setProvider] = useState<ProviderId | null>(null);
  const [picked, setSize] = useState<VmSize | null>(null);
  const chosen = ready.find((entry) => entry.id === provider) ?? ready[0];
  // A size picked on another provider is not one of this one's.
  const size = chosen?.sizes.some((entry) => entry.id === picked) ? picked : chosen && (overview.settings.vmSizes[chosen.id] ?? chosen.defaultSize);
  const facts = [
    ["Moves", "Threads, repositories and everything else in /workspace, unpushed work and OpenCode data included."],
    ["Stays behind", "Tools and files outside /workspace. You install those again."],
    ["Meanwhile", "Terminals and dev servers stop. Messages you send go out once the move is done."],
    ["The old VM", `Sleeps on ${vm.providerLabel} until you delete it. You pay for both VMs until then.`],
  ];
  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle className="break-words leading-snug">Move {vmTitle(vm, overview.projects)} to another provider</DialogTitle>
        <DialogDescription className="sr-only">Pick where it goes, and read what moves with it.</DialogDescription>
      </DialogHeader>
      {chosen ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="move-provider">Provider</FieldLabel>
            <Select value={chosen.id} onValueChange={(value) => setProvider(value as ProviderId)}>
              <SelectTrigger id="move-provider" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {others.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id} disabled={entry.setup.state === "building"}>
                    <ProviderLogo id={entry.id} className="size-4 rounded" />
                    {entry.label}
                    {entry.setup.state === "building" && <span className="text-muted-foreground">Setting up</span>}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {!chosen.existingMachines && chosen.sizes.length > 1 && (
            <Field>
              <FieldLabel htmlFor="move-size">Size</FieldLabel>
              <Select value={size ?? undefined} onValueChange={(value) => setSize(value as VmSize)}>
                <SelectTrigger id="move-size" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {chosen.sizes.map((entry) => (
                    <SelectItem key={entry.id} value={entry.id}>
                      <SizeOption size={entry} provider={chosen} />
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}
        </div>
      ) : (
        <p>{others.length > 0 ? "Your other provider is still setting up. Try again in a few minutes." : "Add another provider in Accounts first."}</p>
      )}
      <dl className="grid gap-x-4 gap-y-1 text-[13px] sm:grid-cols-[auto_1fr] sm:gap-y-2.5">
        {facts.map(([label, text]) => (
          <div key={label} className="contents">
            <dt className="font-medium whitespace-nowrap max-sm:mt-1.5">{label}</dt>
            <dd className="text-muted-foreground">{text}</dd>
          </div>
        ))}
      </dl>
      {action.error && <p className="text-[13px] break-words text-destructive">{action.error}</p>}
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button disabled={!chosen || action.busy} onClick={() => chosen && void action.run(() => api(`/vms/${vm.id}/move`, { body: { provider: chosen.id, size } })).then((ok) => ok && onClose())}>
          Move
        </Button>
      </DialogFooter>
    </>
  );
}

const steps: Record<Exclude<MoveStep, "failed" | "done">, string> = {
  preparing: "Setting up the new VM. This one works as usual until it is ready.",
  waiting: "Waiting for what runs on this VM to finish.",
  stopping: "Stopping T3 and what else runs on this VM.",
  copying: "Copying its files to the new VM.",
  checking: "Checking the copy on the new VM.",
  switching: "Switching over to the new VM.",
};

const gigabytes = (bytes: number) => (bytes / 2 ** 30).toFixed(1);

function Progress({ copied }: { copied: NonNullable<VmMove["copied"]> }) {
  const share = copied.total ? copied.bytes / copied.total : 1;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="h-1 overflow-hidden rounded-full bg-accent" role="progressbar" aria-label="Copied" aria-valuenow={Math.round(share * 100)}>
        <div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(100, share * 100)}%` }} />
      </div>
      <span className="font-mono text-xs text-muted-foreground">
        {gigabytes(copied.bytes)} of {gigabytes(copied.total)} GB
      </span>
    </div>
  );
}

/** In a VM's details: its move while it runs and how it ended, or where the work of an old VM is now. */
export function MoveStatus({ vm }: { vm: VmInfo }) {
  const action = useAction();
  const box = "flex flex-col gap-3 rounded-lg border p-3 text-[13px]";
  const { move } = vm;
  if (vm.movedTo) return <p className={cn(box, "text-muted-foreground")}>Everything in /workspace moved to {vm.movedTo}. This VM stays asleep until you delete it, and you pay for it until then.</p>;
  if (vm.movingFrom) return <p className={cn(box, "text-muted-foreground")}>{vm.movingFrom} is moving here.</p>;
  if (!move) return null;
  const end = () => void action.run(() => api(`/vms/${vm.id}/move`, { method: "DELETE" }));
  const { step } = move;
  return (
    <section className={cn(box, step === "failed" && "border-destructive/30 bg-destructive/10")}>
      <p className="break-words">
        {step === "failed" ? `Could not move to ${move.providerLabel}. ${move.note ?? ""}` : step === "done" ? `Moved to ${move.providerLabel}. ${move.note ?? ""}` : steps[step]}
      </p>
      {move.copied && <Progress copied={move.copied} />}
      {step !== "switching" && (
        <div className="flex gap-2">
          {step === "failed" && canMove(vm) && (
            <Button size="sm" variant="outline" onClick={() => openMove(vm.id)}>
              Try again
            </Button>
          )}
          <Button size="sm" variant={step === "failed" ? "ghost" : "outline"} disabled={action.busy} onClick={end}>
            {moving(vm) ? "Cancel the move" : "Dismiss"}
          </Button>
        </div>
      )}
      {action.error && <p className="text-destructive">{action.error}</p>}
    </section>
  );
}
