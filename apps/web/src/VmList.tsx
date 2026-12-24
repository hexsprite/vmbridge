import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { Search01Icon } from "@hugeicons/core-free-icons";
import type { Overview, VmInfo } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import { actionLabel, canSleep, canWake, costNow, fleetCost, isAwake, nextAction, removeLabel, vmFilters, vmRank, vmStatus, vmSubtitle, vmTitle, type VmAction, type VmFilter } from "@/lib/vm-status";
import { ProviderLogo } from "./brand.tsx";
import { useNarrow } from "./Canvas.tsx";
import { money } from "./Costs.tsx";
import { monthCost, VmStatusLabel } from "./VmStatus.tsx";

const filterIds = Object.keys(vmFilters) as VmFilter[];

/** From this width of the list, rows are a table. Below it, they are two lines. */
const columns = "@3xl:grid-cols-[1rem_2rem_minmax(0,18rem)_minmax(0,1fr)_5.5rem_5.5rem_5.5rem] @3xl:gap-x-4 @3xl:px-4";

/** Kept from rendering for every request in the log, which only the canvas draws. */
export const VmList = memo(function VmList({
  overview,
  checked,
  pending,
  detailsOpen,
  controls,
  onCheck,
  onOpen,
  onAct,
}: {
  overview: Overview;
  checked: ReadonlySet<string>;
  pending: ReadonlySet<string>;
  /** Leaves room for the details beside the list where there is any. */
  detailsOpen: boolean;
  controls: ReactNode;
  onCheck: (ids: ReadonlySet<string>) => void;
  onOpen: (id: string) => void;
  onAct: (action: VmAction, vms: VmInfo[]) => void;
}) {
  const narrow = useNarrow();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<VmFilter>("all");
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const rows = useMemo(
    () =>
      overview.vms
        .map((vm) => {
          const projects = overview.projects.filter((project) => vm.projects.includes(project.id));
          const text = [vm.name, vm.providerLabel, vm.sizeLabel, ...projects.flatMap((project) => [project.title, project.url]), ...[...vm.sessions, ...vm.openCodeSessions].map((session) => session.title)];
          return { vm, title: vmTitle(vm, overview.projects), subtitle: vmSubtitle(vm, overview.projects), text: text.join("\n").toLowerCase() };
        })
        .sort((a, b) => vmRank(a.vm) - vmRank(b.vm) || a.title.localeCompare(b.title, undefined, { numeric: true }) || a.vm.createdAt - b.vm.createdAt),
    [overview],
  );
  const needle = query.trim().toLowerCase();
  const shown = rows.filter((row) => vmFilters[filter].match(row.vm) && row.text.includes(needle));
  // Only what is on screen counts, so a filter never hides a VM an action is about to reach.
  const chosen = shown.filter((row) => checked.has(row.vm.id)).map((row) => row.vm);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "/" || document.activeElement?.closest("input, textarea, [role=alertdialog], [role=dialog]")) return;
      event.preventDefault();
      search.current?.focus();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  /** Up and down go to the same control in the next row, so a long list is not a hundred presses of Tab. */
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && chosen.length > 0) {
      event.preventDefault();
      onCheck(new Set());
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const control = (event.target as Element).closest<HTMLElement>("[data-control]");
    const items = [...(list.current?.children ?? [])];
    const from = control ? items.findIndex((item) => item.contains(control)) : -1;
    if (from < 0 && event.target !== search.current) return;
    const to = items[event.key === "ArrowDown" ? from + 1 : from - 1];
    const next = to?.querySelector<HTMLElement>(`[data-control="${control?.dataset.control}"]`) ?? to?.querySelector<HTMLElement>("[data-control=open]");
    if (!next) return;
    event.preventDefault();
    next.focus();
  };

  const selectAll = (className: string) => (
    <Checkbox
      aria-label="Select all"
      className={className}
      disabled={shown.length === 0}
      checked={chosen.length > 0 && (chosen.length === shown.length || "indeterminate")}
      onCheckedChange={(next) => onCheck(new Set(next === true ? shown.map((row) => row.vm.id) : []))}
    />
  );

  const cost = fleetCost(overview.vms);

  return (
    <div className={cn("flex h-full flex-col", detailsOpen && "lg:pr-[412px]")} onKeyDown={onKeyDown}>
      <div className="@container flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b p-3 @3xl:flex-nowrap @3xl:px-4">
          <InputGroup className="h-9 min-w-0 flex-1">
            <InputGroupAddon>
              <HugeiconsIcon icon={Search01Icon} strokeWidth={1.75} />
            </InputGroupAddon>
            <InputGroupInput
              ref={search}
              aria-label="Search VMs"
              placeholder={narrow ? "Search" : "Search by repository, VM, thread or provider"}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <InputGroupAddon align="inline-end" className="max-sm:hidden">
              <Kbd>/</Kbd>
            </InputGroupAddon>
          </InputGroup>
          {/* Joined like a button group, and separate pills on phones. */}
          <div role="group" aria-label="Filter" className="order-last flex w-full max-sm:flex-wrap max-sm:gap-1 @3xl:order-none @3xl:w-auto">
            {filterIds.map((id) => (
              <Button
                key={id}
                variant={filter === id ? "secondary" : "outline"}
                size="lg"
                className={cn("max-sm:rounded-full max-sm:px-2 sm:rounded-none sm:px-3 sm:not-first:border-l-0 sm:first:rounded-l-lg sm:last:rounded-r-lg", filter === id && "border-input")}
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
              >
                {vmFilters[id].label}
                <span className="text-xs text-muted-foreground tabular-nums">{overview.vms.filter(vmFilters[id].match).length}</span>
              </Button>
            ))}
          </div>
          {controls}
        </div>

        {overview.vms.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No VMs yet</EmptyTitle>
              <EmptyDescription>VMs appear when work starts.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="flex items-center gap-3 border-b px-3 py-2.5 text-[13px] text-muted-foreground @3xl:px-4">
              {selectAll("@3xl:hidden")}
              <span className="flex flex-wrap gap-x-5 gap-y-0.5 tabular-nums [&_b]:font-semibold [&_b]:text-foreground">
                <span>
                  <b>{overview.vms.filter(isAwake).length}</b> awake,{" "}
                  {cost.unknown === overview.vms.length ? (
                    "cost unknown"
                  ) : (
                    <>
                      <b>{money({ amount: cost.hourly, partial: false })}</b> an hour
                      {cost.unknown > 0 && `, plus ${cost.unknown} at unknown prices`}
                    </>
                  )}
                </span>
                <span>
                  <b>{money(overview.budget.spent)}</b> this month (estimates)
                </span>
              </span>
            </div>
            <div className={cn("sticky top-0 z-20 hidden items-center border-b bg-background py-2 text-xs text-muted-foreground @3xl:grid", columns)}>
              {selectAll("")}
              <span className="col-span-2">VM</span>
              <span>State</span>
              <span className="text-right">Cost now</span>
              <span className="text-right">This month</span>
            </div>
            <ul ref={list} aria-label="VMs" className={cn(chosen.length > 0 && "pb-20")}>
              {shown.map(({ vm, title, subtitle }) => (
                <VmRow
                  key={vm.id}
                  vm={vm}
                  title={title}
                  subtitle={subtitle}
                  checked={checked.has(vm.id)}
                  busy={pending.has(vm.id)}
                  onCheck={(next) => onCheck(new Set(next ? [...checked, vm.id] : [...checked].filter((id) => id !== vm.id)))}
                  onOpen={onOpen}
                  onAct={onAct}
                />
              ))}
            </ul>
            {shown.length === 0 && <p className="px-4 py-10 text-center text-sm text-muted-foreground">No VMs match.</p>}
          </div>
        )}
      </div>
      {chosen.length > 0 && <BulkBar vms={chosen} busy={chosen.some((vm) => pending.has(vm.id))} className={cn(detailsOpen && "lg:mr-[412px]")} onAct={onAct} />}
    </div>
  );
});

function VmRow({
  vm,
  title,
  subtitle,
  checked,
  busy,
  onCheck,
  onOpen,
  onAct,
}: {
  vm: VmInfo;
  title: string;
  subtitle: string | null;
  checked: boolean;
  busy: boolean;
  onCheck: (checked: boolean) => void;
  onOpen: (id: string) => void;
  onAct: (action: VmAction, vms: VmInfo[]) => void;
}) {
  const { kind, detail } = vmStatus(vm, Date.now());
  const next = nextAction(vm);
  const label = next && actionLabel(next, vm);
  const failed = kind === "failed";
  const month = monthCost(vm.cost);
  return (
    <li className={cn("relative grid grid-cols-[1rem_2rem_minmax(0,1fr)_auto] items-center gap-x-3 border-b px-3 py-2.5 hover:bg-muted/50", columns, checked && "bg-primary/10 hover:bg-primary/15")}>
      <Checkbox data-control="check" aria-label={`Select ${title}`} className="z-10 row-span-2 @3xl:row-span-1" checked={checked} onCheckedChange={(state) => onCheck(state === true)} />
      <ProviderLogo id={vm.provider} className="row-span-2 size-8 rounded-lg @3xl:row-span-1" />
      <div className="flex min-w-0 flex-col">
        {/* Covers the row, so a click anywhere in it opens the details. */}
        <button
          type="button"
          data-control="open"
          className="truncate text-left text-sm font-medium outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
          onClick={() => onOpen(vm.id)}
        >
          {title}
        </button>
        <span className="hidden truncate text-xs text-muted-foreground @3xl:block">{[subtitle, vm.sizeLabel].filter(Boolean).join(" · ")}</span>
      </div>
      <div className="col-start-3 row-start-2 flex min-w-0 flex-col @3xl:col-start-auto @3xl:row-start-auto">
        <VmStatusLabel vm={vm} className="@3xl:text-sm" />
        {detail && (
          // On phones only what a starting VM does, as that changes every few seconds.
          <span className={cn("truncate pl-4 text-xs", !vm.progress && "hidden @3xl:block", detail === vm.problem && !failed ? "text-destructive" : "text-muted-foreground")} title={detail}>
            {detail}
          </span>
        )}
      </div>
      <span className={cn("col-start-4 row-span-2 row-start-1 text-right font-mono text-xs text-muted-foreground @3xl:col-start-auto @3xl:row-span-1 @3xl:row-start-auto", vm.cost.hourly && !vm.cost.diskOnly && "@3xl:text-foreground", failed && "hidden @3xl:block")}>
        <span className="sr-only">Cost now: </span>
        {costNow(vm.cost)}
      </span>
      <span className={cn("hidden text-right font-mono text-xs @3xl:block", month === "Unknown" && "text-muted-foreground")}>
        <span className="sr-only">This month: </span>
        {month}
      </span>
      <span className={cn("col-start-4 row-span-2 row-start-1 justify-self-end @3xl:col-start-auto @3xl:row-span-1 @3xl:row-start-auto", !failed && "hidden @3xl:block")}>
        {next && (
          <Button
            data-control="act"
            variant={next === "delete" ? "destructive" : failed ? "default" : "outline"}
            size="sm"
            className="relative z-10 aria-disabled:opacity-50"
            aria-label={`${label}: ${title}`}
            // Not disabled, which would drop the keyboard's place in the list.
            aria-disabled={busy}
            onClick={() => !busy && onAct(next, [vm])}
          >
            {label}
          </Button>
        )}
      </span>
    </li>
  );
}

function BulkBar({ vms, busy, className, onAct }: { vms: VmInfo[]; busy: boolean; className?: string; onAct: (action: VmAction, vms: VmInfo[]) => void }) {
  const awake = vms.filter(canSleep);
  const asleep = vms.filter(canWake);
  const label = (verb: string, own: VmInfo[]) => (
    <span>
      {verb} {own.length}
      <span className="max-sm:sr-only">{own.length === 1 ? " VM" : " VMs"}</span>
    </span>
  );
  return (
    <div className={cn("pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-2", className)}>
      <div role="toolbar" aria-label="Selected VMs" className="pointer-events-auto flex items-center gap-2 rounded-xl border bg-popover p-2 pl-4 shadow-lg shadow-black">
        <span role="status" className="mr-1 text-sm whitespace-nowrap">
          {vms.length} selected
        </span>
        {asleep.length > 0 && (
          <Button variant="outline" disabled={busy} onClick={() => onAct("wake", asleep)}>
            {label("Wake", asleep)}
          </Button>
        )}
        {awake.length > 0 && (
          <Button variant="outline" disabled={busy} onClick={() => onAct("sleep", awake)}>
            {label("Sleep", awake)}
          </Button>
        )}
        <Button variant="destructive" disabled={busy} onClick={() => onAct("delete", vms)}>
          {removeLabel(vms)}
        </Button>
      </div>
    </div>
  );
}
