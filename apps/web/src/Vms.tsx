import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { HugeiconsIcon } from "@hugeicons/react";
import { FlowConnectionIcon, ListViewIcon } from "@hugeicons/core-free-icons";
import type { Overview, ProjectInfo, TrafficEvent, VmInfo } from "@vmbridge/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { interrupts, removeLabel, vmTitle, type VmAction } from "@/lib/vm-status";
import { api } from "./api.ts";
import { Canvas, NewVm, VmDetails } from "./Canvas.tsx";
import { VmList } from "./VmList.tsx";

const views = [
  { id: "list", label: "List", icon: ListViewIcon },
  { id: "canvas", label: "Canvas", icon: FlowConnectionIcon },
] as const;
type View = (typeof views)[number]["id"];

/** The canvas is hard to read from this many VMs, so the list opens until the user picks one. */
const listFrom = 5;
const viewKey = "vmbridge.vms-view";

function savedView(): View | undefined {
  try {
    const saved = localStorage.getItem(viewKey);
    return views.find((view) => view.id === saved)?.id;
  } catch {
    // Storage is blocked: the choice lasts until the page reloads.
    return undefined;
  }
}

function saveView(view: View) {
  try {
    localStorage.setItem(viewKey, view);
  } catch {}
}

const requests: Record<VmAction, (id: string) => Promise<unknown>> = {
  sleep: (id) => api(`/vms/${id}/sleep`, { body: {} }),
  wake: (id) => api(`/vms/${id}/wake`, { body: {} }),
  create: (id) => api(`/vms/${id}/create`, { body: {} }),
  delete: (id) => api(`/vms/${id}`, { method: "DELETE" }),
};

/** One request per VM, and those that failed. Four at a time: browsers allow six to a server, and the live updates hold one. */
export async function sendEach(action: VmAction, vms: VmInfo[]) {
  const queue = [...vms];
  const failed: { vm: VmInfo; reason: string }[] = [];
  const worker = async () => {
    for (let vm = queue.shift(); vm; vm = queue.shift()) {
      try {
        await requests[action](vm.id);
      } catch (error) {
        failed.push({ vm, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return failed;
}

export function Vms({ overview, traffic, onPair }: { overview: Overview; traffic: TrafficEvent[]; onPair: () => void }) {
  const [view, setView] = useState<View>(() => savedView() ?? (overview.vms.length >= listFrom ? "list" : "canvas"));
  const [selected, setSelected] = useState<string | null>(null);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [asking, setAsking] = useState<{ action: "sleep" | "delete"; ids: string[]; open: boolean }>({ action: "sleep", ids: [], open: false });
  // Closing the details puts the keyboard back where it was.
  const opener = useRef<Element | null>(null);
  const asker = useRef<Element | null>(null);
  const vm = overview.vms.find((entry) => entry.id === selected) ?? null;

  const select = useCallback((id: string | null) => {
    if (id) opener.current = document.activeElement;
    else refocus(opener.current);
    setSelected(id);
  }, []);

  const run = async (action: VmAction, vms: VmInfo[]) => {
    const ids = new Set(vms.map((entry) => entry.id));
    setPending((current) => new Set([...current, ...ids]));
    const failed = await sendEach(action, vms);
    setPending((current) => new Set([...current].filter((id) => !ids.has(id))));
    // Those that failed stay checked, to try again.
    setChecked((current) => new Set([...current].filter((id) => !ids.has(id) || failed.some((entry) => entry.vm.id === id))));
    if (failed.length === 0) return;
    toast.error(vms.length === 1 ? `Could not ${action} ${vmTitle(vms[0]!, overview.projects)}` : `Could not ${action} ${failed.length} of ${vms.length} VMs`, {
      duration: 15_000,
      // Not at the bottom, where it would cover the details' own buttons, such as "Try again".
      position: "top-center",
      description: (
        <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto">
          {failed.map((entry) => (
            <li key={entry.vm.id} className="break-words">
              {vms.length > 1 && `${vmTitle(entry.vm, overview.projects)}: `}
              {entry.reason}
            </li>
          ))}
        </ul>
      ),
    });
  };

  /** Asks first before a delete, and before a sleep that would stop something. */
  const act = useCallback(
    (action: VmAction, vms: VmInfo[]) => {
      if (action === "delete" || (action === "sleep" && vms.some((entry) => interrupts(entry, "").length > 0))) {
        asker.current = document.activeElement;
        setAsking({ action, ids: vms.map((entry) => entry.id), open: true });
      } else void run(action, vms);
    },
    [overview],
  );

  // Kept between renders, so a request in the log does not render the list (see VmList).
  const controls = useMemo(
    () => (
      <>
        <ButtonGroup>
          {views.map((entry) => (
            <Button
              key={entry.id}
              variant={view === entry.id ? "secondary" : "outline"}
              size="lg"
              className={view === entry.id ? "border-input" : "bg-card"}
              aria-label={entry.label}
              aria-pressed={view === entry.id}
              onClick={() => {
                setView(entry.id);
                saveView(entry.id);
              }}
            >
              <HugeiconsIcon icon={entry.icon} strokeWidth={1.75} className="sm:hidden" />
              <span className="max-sm:hidden">{entry.label}</span>
            </Button>
          ))}
        </ButtonGroup>
        <NewVm overview={overview} />
      </>
    ),
    [view, overview],
  );

  return (
    <div className="relative h-full">
      {view === "list" ? (
        <VmList overview={overview} checked={checked} pending={pending} detailsOpen={vm !== null} controls={controls} onCheck={setChecked} onOpen={select} onAct={act} />
      ) : (
        <Canvas overview={overview} traffic={traffic} selected={selected} controls={controls} onSelect={select} onAct={act} onPair={onPair} />
      )}
      {vm && <VmDetails key={vm.id} vm={vm} overview={overview} busy={pending.has(vm.id)} onAct={act} onClose={() => select(null)} />}
      <Confirm
        action={asking.action}
        open={asking.open}
        // Looked up on each render, so it names work that started, or a repository that joined, while it was open.
        vms={overview.vms.filter((entry) => asking.ids.includes(entry.id))}
        projects={overview.projects}
        onClose={() => setAsking((current) => ({ ...current, open: false }))}
        onClosed={() => refocus(asker.current)}
        onConfirm={(vms) => void run(asking.action, vms)}
      />
    </div>
  );
}

const refocus = (element: Element | null) => element instanceof HTMLElement && element.focus({ preventScroll: true });

export function Confirm({
  action,
  open,
  vms,
  projects,
  onClose,
  onClosed,
  onConfirm,
}: {
  action: "sleep" | "delete";
  open: boolean;
  vms: VmInfo[];
  projects: ProjectInfo[];
  onClose: () => void;
  onClosed: () => void;
  onConfirm: (vms: VmInfo[]) => void;
}) {
  const [only] = vms.length === 1 ? vms : [];
  const running = vms.flatMap((vm) => interrupts(vm, vmTitle(vm, projects)));
  // Deleting several names each one, since only their number is in the title.
  const lines = action === "delete" && !only ? [...running, ...vms.map((vm) => vmTitle(vm, projects))] : running;
  const verb = action === "sleep" ? "Sleep" : removeLabel(vms);
  const name = only ? (action === "sleep" ? vmTitle(only, projects) : only.name) : `${vms.length} VMs`;
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent
        // It has no trigger to go back to by itself.
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onClosed();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">
            {verb} {name}?
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex w-full min-w-0 flex-col gap-2 break-words">
              {action === "delete" && <p>{only ? deleteWarning(only, projects.filter((project) => only.projects.includes(project.id))) : deleteManyWarning(vms)}</p>}
              {lines.length > 0 ? (
                <ul className="flex max-h-48 flex-col gap-1.5 overflow-y-auto">
                  {lines.map((line, index) => (
                    <li key={index}>{line}</li>
                  ))}
                </ul>
              ) : (
                action === "sleep" && <p>Nothing is running now.</p>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant={action === "delete" ? "destructive" : "default"} disabled={vms.length === 0} onClick={() => onConfirm(vms)}>
            {action === "delete" ? verb : running.length > 0 ? "Sleep anyway" : "Sleep"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** What deleting a VM loses. It names the repositories on it, as several can share one VM. */
function deleteWarning(vm: VmInfo, projects: ProjectInfo[]) {
  if (vm.existingMachine) return "VM Bridge stops the instance and frees it for another VM. Its disk is kept, but its T3 threads are cleared when a VM uses it again.";
  const lost = "Its disk and any work that is not pushed are lost.";
  if (projects.length === 0) return lost;
  // Two repositories with the same name, from different owners, get their owner's name too.
  const label = (project: ProjectInfo) => {
    if (projects.filter((other) => other.title === project.title).length < 2) return project.title;
    const owner = URL.parse(project.url)?.pathname.split("/").filter(Boolean).at(-2);
    return owner ? `${owner}/${project.title}` : project.title;
  };
  const names = new Intl.ListFormat("en", { type: "conjunction" }).format(projects.map(label));
  return `It holds ${names}. ${lost}`;
}

function deleteManyWarning(vms: VmInfo[]) {
  if (vms.every((vm) => vm.existingMachine)) return "VM Bridge stops the instances and frees them for other VMs. Their disks are kept, but their T3 threads are cleared when a VM uses them again.";
  const kept = vms.some((vm) => vm.existingMachine) ? ", except on your own instances, which VM Bridge only stops" : "";
  return `Their disks and any work that is not pushed are lost${kept}.`;
}
