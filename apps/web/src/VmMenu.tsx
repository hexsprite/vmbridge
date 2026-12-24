import { useEffect, useRef, useState } from "react";
import type { Overview } from "@vmbridge/contracts";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { vmRank, vmStatus, vmTitle } from "@/lib/vm-status";
import { ProviderLogo } from "./brand.tsx";

// On a Mac, Ctrl+K deletes to the end of the line in a text field.
const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent);

/** Ctrl+K, or Cmd+K on a Mac, from any page: type to find a VM, and Enter opens it. */
export function VmMenu({ overview, onOpen }: { overview: Overview; onOpen: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const picked = useRef(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || !(isMac ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey) return;
      event.preventDefault();
      // Not over a question that waits for an answer.
      setOpen((current) => !current && !document.querySelector("[role=dialog], [role=alertdialog]"));
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  const vms = open ? overview.vms.map((vm) => ({ vm, title: vmTitle(vm, overview.projects) })) : [];
  vms.sort((a, b) => vmRank(a.vm) - vmRank(b.vm) || a.title.localeCompare(b.title, undefined, { numeric: true }));
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        picked.current = false;
        setOpen(next);
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="top-1/4 translate-y-0 overflow-hidden rounded-xl! p-0 sm:max-w-lg"
        // The details it opened have the keyboard by then.
        onCloseAutoFocus={(event) => picked.current && event.preventDefault()}
      >
        <DialogTitle className="sr-only">Go to a VM</DialogTitle>
        <Command>
          <CommandInput placeholder="Go to a VM" />
          <CommandList>
            <CommandEmpty>{overview.vms.length ? "No VMs match." : "No VMs yet."}</CommandEmpty>
            <CommandGroup>
              {vms.map(({ vm, title }) => (
                <CommandItem
                  key={vm.id}
                  value={vm.id}
                  className="data-[selected=true]:bg-accent"
                  keywords={[title, vm.name, vm.providerLabel, ...[...vm.sessions, ...vm.openCodeSessions].map((session) => session.title)]}
                  onSelect={() => {
                    picked.current = true;
                    setOpen(false);
                    onOpen(vm.id);
                  }}
                >
                  <ProviderLogo id={vm.provider} className="size-5 rounded" />
                  <span className="min-w-0 truncate">{title}</span>
                  <CommandShortcut className="shrink-0 tracking-normal group-data-selected/command-item:text-muted-foreground">{vmStatus(vm, Date.now()).label}</CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
