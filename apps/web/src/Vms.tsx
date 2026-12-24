import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryState } from "nuqs";
import { toast } from "sonner";
import { HugeiconsIcon } from "@hugeicons/react";
import { FlowConnectionIcon, ListViewIcon } from "@hugeicons/core-free-icons";
import { releaseWarning, type Overview, type ProjectInfo, type TrafficEvent, type VmInfo } from "@vmbridge/contracts";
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
import { interrupts, isAwake, removeLabel, restartInterrupts, vmTitle, works, type VmAction } from "@/lib/vm-status";
import { cn } from "@/lib/utils";
import { api, ApiError } from "./api.ts";
import { Canvas, NewVm, VmDetails } from "./Canvas.tsx";
import { usePresence } from "./motion.tsx";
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

const actions: Record<VmAction, { send: (id: string) => Promise<unknown>; verb: string }> = {
  sleep: { send: (id) => api(`/vms/${id}/sleep`, { body: {} }), verb: "sleep" },
  "sleep-now": { send: (id) => api(`/vms/${id}/sleep`, { body: { force: true } }), verb: "sleep" },
  "sleep-when-done": { send: (id) => api(`/vms/${id}/sleep`, { body: { whenDone: true } }), verb: "sleep" },
  "cancel-sleep": { send: (id) => api(`/vms/${id}/sleep`, { method: "DELETE" }), verb: "cancel the sleep of" },
  restart: { send: (id) => api(`/vms/${id}/restart`, { body: {} }), verb: "restart T3 on" },
  "restart-now": { send: (id) => api(`/vms/${id}/restart`, { body: { force: true } }), verb: "restart T3 on" },
  wake: { send: (id) => api(`/vms/${id}/wake`, { body: {} }), verb: "wake" },
  create: { send: (id) => api(`/vms/${id}/create`, { body: {} }), verb: "create" },
  delete: { send: (id) => api(`/vms/${id}`, { method: "DELETE" }), verb: "delete" },
};

interface Failure {
  vm: VmInfo;
  reason: string;
  /** Something runs on the VM, which the user can decide about. */
  running: boolean;
}

interface Question {
  action: "sleep" | "restart" | "delete";
  ids: string[];
  open: boolean;
  /** What the server said still runs, by VM: more than the dashboard may know yet. */
  running?: Record<string, string>;
}

/** One request per VM, and those that failed. Four at a time: browsers allow six to a server, and the live updates hold one. */
export async function sendEach(action: VmAction, vms: VmInfo[]) {
  const queue = [...vms];
  const failed: Failure[] = [];
  const worker = async () => {
    for (let vm = queue.shift(); vm; vm = queue.shift()) {
      try {
        await actions[action].send(vm.id);
      } catch (error) {
        failed.push({ vm, reason: error instanceof Error ? error.message : String(error), running: error instanceof ApiError && error.status === 409 });
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return failed;
}

export function Vms({ overview, traffic, onPair }: { overview: Overview; traffic: TrafficEvent[]; onPair: () => void }) {
  const [view, setView] = useState<View>(() => savedView() ?? (overview.vms.length >= listFrom ? "list" : "canvas"));
  // In the address, so a reload keeps it open and other pages can link to it.
  const [selected, setSelected] = useQueryState("vm");
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [asking, setAsking] = useState<Question>({ action: "sleep", ids: [], open: false });
  // Closing the details puts the keyboard back where it was.
  const opener = useRef<Element | null>(null);
  const asker = useRef<Element | null>(null);
  const vm = overview.vms.find((entry) => entry.id === selected) ?? null;
  const details = usePresence(vm, 200);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => panel.current?.focus({ preventScroll: true }), [vm?.id]);

  const select = useCallback((id: string | null) => {
    if (id) opener.current = document.activeElement;
    else refocus(opener.current);
    void setSelected(id);
  }, []);
  // Deleted, here or since the link to it was made.
  useEffect(() => {
    if (selected && !vm) void setSelected(null);
  }, [selected, vm]);

  const run = async (action: VmAction, vms: VmInfo[]) => {
    const ids = new Set(vms.map((entry) => entry.id));
    setPending((current) => new Set([...current, ...ids]));
    const results = await sendEach(action, vms);
    setPending((current) => new Set([...current].filter((id) => !ids.has(id))));
    // Those that failed stay checked, to try again.
    setChecked((current) => new Set([...current].filter((id) => !ids.has(id) || results.some((entry) => entry.vm.id === id))));
    // Work started just before the click, so the user gets the question after all.
    const asks = action === "sleep" || action === "restart" ? action : null;
    const refused = asks ? results.filter((entry) => entry.running) : [];
    if (asks && refused.length > 0) {
      asker.current = document.activeElement;
      setAsking({ action: asks, ids: refused.map((entry) => entry.vm.id), open: true, running: Object.fromEntries(refused.map((entry) => [entry.vm.id, entry.reason])) });
    }
    const failed = results.filter((entry) => !refused.includes(entry));
    if (failed.length === 0) return;
    const { verb } = actions[action];
    toast.error(vms.length === 1 ? `Could not ${verb} ${vmTitle(vms[0]!, overview.projects)}` : `Could not ${verb} ${failed.length} of ${vms.length} VMs`, {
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

  /** Asks first before a delete, and before a sleep or restart that would stop something. */
  const act = useCallback(
    (action: VmAction, vms: VmInfo[]) => {
      const stops = action === "restart" ? restartInterrupts : interrupts;
      const asks = action === "delete" || ((action === "sleep" || action === "restart") && vms.some((entry) => stops(entry, "").length > 0));
      if (asks) {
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
      {details.shown && (
        // One panel for every VM: picking another changes what is in it, and the panel stays.
        <aside
          ref={panel}
          tabIndex={-1}
          aria-label={vmTitle(details.shown, overview.projects)}
          inert={details.leaving}
          className={cn(
            details.leaving ? "panel-out" : "panel-in",
            "absolute inset-x-2 bottom-2 z-10 flex max-h-[65%] flex-col rounded-xl border bg-card shadow-2xl shadow-black outline-none sm:inset-x-auto sm:top-3 sm:right-3 sm:bottom-3 sm:max-h-none sm:w-[400px]",
          )}
        >
          <VmDetails key={details.shown.id} vm={details.shown} overview={overview} busy={pending.has(details.shown.id)} onAct={act} onClose={() => select(null)} />
        </aside>
      )}
      <Confirm
        action={asking.action}
        open={asking.open}
        // Looked up on each render, so it names work that started, or a repository that joined, while it was open.
        vms={overview.vms.filter((entry) => asking.ids.includes(entry.id))}
        projects={overview.projects}
        running={asking.running}
        onClose={() => setAsking((current) => ({ ...current, open: false }))}
        onClosed={() => refocus(asker.current)}
        onConfirm={(action, vms) => void run(action, vms)}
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
  running: refused = {},
  onClose,
  onClosed,
  onConfirm,
}: {
  action: Question["action"];
  open: boolean;
  vms: VmInfo[];
  projects: ProjectInfo[];
  running?: Record<string, string>;
  onClose: () => void;
  onClosed: () => void;
  onConfirm: (action: VmAction, vms: VmInfo[]) => void;
}) {
  const [only] = vms.length === 1 ? vms : [];
  const running = vms.flatMap((vm) => {
    const title = vmTitle(vm, projects);
    const lines = (action === "restart" ? restartInterrupts : interrupts)(vm, title);
    const reason = refused[vm.id];
    return lines.length > 0 || !reason ? lines : [only ? reason : `${title}: ${reason}`];
  });
  // A question waits for the user however long, so only for work that ends by itself.
  const canWait = action === "sleep" && vms.some((vm) => works(vm) || (refused[vm.id] && isAwake(vm)));
  // Deleting several names each one, since only their number is in the title.
  const lines = action === "delete" && !only ? [...running, ...vms.map((vm) => vmTitle(vm, projects))] : running;
  const verb = action === "sleep" ? "Sleep" : action === "restart" ? "Restart T3 on" : removeLabel(vms);
  const name = only ? (action === "delete" ? only.name : vmTitle(only, projects)) : `${vms.length} VMs`;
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
              {action === "restart" && running.length > 0 && <p>A restart interrupts its threads.</p>}
              {lines.length > 0 ? (
                <ul className="flex max-h-48 flex-col gap-1.5 overflow-y-auto">
                  {lines.map((line, index) => (
                    <li key={index}>{line}</li>
                  ))}
                </ul>
              ) : (
                action !== "delete" && <p>Nothing is running now.</p>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant={action === "delete" ? "destructive" : canWait ? "outline" : "default"}
            disabled={vms.length === 0}
            onClick={() => onConfirm(action !== "delete" && running.length > 0 ? `${action}-now` : action, vms)}
          >
            {action === "restart" ? "Restart T3" : action === "delete" ? verb : running.length > 0 ? "Sleep now" : "Sleep"}
          </AlertDialogAction>
          {canWait && <AlertDialogAction onClick={() => onConfirm("sleep-when-done", vms)}>Sleep when done</AlertDialogAction>}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** What deleting a VM loses. It names the repositories on it, as several can share one VM. */
function deleteWarning(vm: VmInfo, projects: ProjectInfo[]) {
  if (vm.movedTo && !vm.existingMachine) return `Everything in /workspace moved to ${vm.movedTo}. Files elsewhere on this VM are lost.`;
  // Its next VM would get the current sign-ins on the same machine.
  if (vm.existingMachine) return `${releaseWarning(vm.provider)}${vm.distrusted ? " A new VM can then use this machine. If you do not trust it, take it off your list in Accounts first." : ""}`;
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
  if (vms.every((vm) => vm.existingMachine)) return [...new Set(vms.map((vm) => vm.provider))].map((provider) => releaseWarning(provider, true)).join(" ");
  const kept = vms.some((vm) => vm.existingMachine) ? ", except on your own machines, which keep their disks but not these VMs' threads" : "";
  return `Their disks and any work that is not pushed are lost${kept}.`;
}
