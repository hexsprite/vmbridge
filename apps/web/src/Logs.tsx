import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { parseAsString, useQueryState, useQueryStates } from "nuqs";
import { HugeiconsIcon } from "@hugeicons/react";
import { ArrowDown01Icon, File01Icon, LaptopIcon, PauseIcon, PlayIcon, Search01Icon } from "@hugeicons/core-free-icons";
import type { Overview, TrafficEvent, VmInfo } from "@vmbridge/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { durationTone, loggedVms, logFilters, type LogFilter } from "@/lib/logs";
import { cn } from "@/lib/utils";
import { clock, duration, useTick } from "./api.ts";
import { Logo, ProviderLogo } from "./brand.tsx";

/** Identical requests in a row (T3 polls a lot) fold into one line with a count. */
interface Row {
  first: TrafficEvent;
  last: TrafficEvent;
  count: number;
  totalMs: number;
  maxMs: number;
}

const sameRequest = (a: TrafficEvent, b: TrafficEvent) =>
  a.kind === b.kind && a.operation === b.operation && a.clientId === b.clientId && a.vmId === b.vmId && a.provider === b.provider && (a.status ?? "ok") === (b.status ?? "ok");

function fold(events: TrafficEvent[]): Row[] {
  const rows: Row[] = [];
  for (const event of events) {
    const ms = event.durationMs ?? 0;
    const previous = rows.at(-1);
    if (previous && sameRequest(previous.last, event)) {
      previous.last = event;
      previous.count += 1;
      previous.totalMs += ms;
      previous.maxMs = Math.max(previous.maxMs, ms);
    } else {
      rows.push({ first: event, last: event, count: 1, totalMs: ms, maxMs: ms });
    }
  }
  return rows;
}

const kindBar: Record<TrafficEvent["kind"], string> = {
  rpc: "bg-primary",
  http: "bg-sky-500",
  provider: "bg-warning",
  system: "bg-faint",
};

const kindLabel: Record<TrafficEvent["kind"], string> = {
  rpc: "RPC",
  http: "HTTP",
  provider: "Provider",
  system: "System",
};

const histogramBuckets = 40;
const histogramSpanMs = 10 * 60_000;

function Histogram({ events, now }: { events: TrafficEvent[]; now: number }) {
  const bucketMs = histogramSpanMs / histogramBuckets;
  const start = now - histogramSpanMs;
  const buckets = Array.from({ length: histogramBuckets }, () => ({ ok: 0, error: 0 }));
  for (const event of events) {
    if (event.at < start) continue;
    const bucket = buckets[Math.min(histogramBuckets - 1, Math.floor((event.at - start) / bucketMs))]!;
    if (event.status === "error") bucket.error += 1;
    else bucket.ok += 1;
  }
  const peak = Math.max(1, ...buckets.map((bucket) => bucket.ok + bucket.error));
  return (
    <div className="flex flex-col gap-1 border-b px-4 pt-3 pb-2">
      <div className="flex h-12 items-end gap-[3px]">
        {buckets.map((bucket, index) => {
          const total = bucket.ok + bucket.error;
          return (
            <Tooltip key={index}>
              <TooltipTrigger asChild>
                <div className="flex h-full flex-1 flex-col justify-end">
                  {total > 0 ? (
                    <div className="flex flex-col overflow-hidden rounded-[2px] transition-[height] duration-300" style={{ height: `${Math.max(8, (total / peak) * 100)}%` }}>
                      {bucket.error > 0 && <div className="bg-destructive" style={{ flex: bucket.error }} />}
                      {bucket.ok > 0 && <div className="bg-primary/60" style={{ flex: bucket.ok }} />}
                    </div>
                  ) : (
                    <div className="h-px bg-border" />
                  )}
                </div>
              </TooltipTrigger>
              <TooltipContent>
                {clock(start + index * bucketMs).slice(0, 5)}: {bucket.ok} ok{bucket.error > 0 ? `, ${bucket.error} failed` : ""}
              </TooltipContent>
            </Tooltip>
          );
        })}
      </div>
      <div className="flex justify-between font-mono text-[11px] text-faint">
        <span>10 min ago</span>
        <span>now</span>
      </div>
    </div>
  );
}

const filterIds = Object.keys(logFilters) as LogFilter[];

/** Opens Logs with only this VM's lines. */
export function VmLogsLink({ vm }: { vm: VmInfo }) {
  const [, setUrl] = useQueryStates({ view: parseAsString, tab: parseAsString, q: parseAsString, vm: parseAsString });
  return (
    <Button variant="outline" size="sm" className="self-start" onClick={() => void setUrl({ view: "logs", tab: null, q: vm.name, vm: null })}>
      <HugeiconsIcon icon={File01Icon} data-icon="inline-start" strokeWidth={1.75} />
      Show logs
    </Button>
  );
}

export function Logs({ overview, traffic }: { overview: Overview; traffic: TrafficEvent[] }) {
  const now = useTick(5_000);
  const [query, setQuery] = useQueryState("q", parseAsString.withDefault(""));
  const [filter, setFilter] = useState<LogFilter>("vms");
  const [paused, setPaused] = useState<TrafficEvent[] | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  const clients = useMemo(() => new Map(overview.clients.map((client) => [client.id, client.name])), [overview.clients]);
  const events = paused ?? traffic;
  const vms = useMemo(() => loggedVms(overview.vms, events), [overview.vms, events]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return events.filter((event) => {
      if (!logFilters[filter].match(event)) return false;
      if (!needle) return true;
      const haystack = [event.operation, event.reason, event.provider, event.kind, clients.get(event.clientId ?? ""), vms.get(event.vmId ?? "")?.name].join(" ").toLowerCase();
      return haystack.includes(needle);
    });
  }, [events, query, filter, clients, vms]);
  const rows = useMemo(() => fold(shown), [shown]);

  // Follow new lines while the view is at the bottom, like a terminal.
  useLayoutEffect(() => {
    if (atBottom && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [rows, atBottom]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "/" && document.activeElement?.tagName !== "INPUT" && document.activeElement?.tagName !== "TEXTAREA") {
        event.preventDefault();
        search.current?.focus();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  const failures = events.filter(logFilters.errors.match).length;
  const shownFailures = shown.filter(logFilters.errors.match).length;

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b p-3">
        <InputGroup className="h-9 min-w-48 flex-1">
          <InputGroupAddon>
            <HugeiconsIcon icon={Search01Icon} strokeWidth={1.75} />
          </InputGroupAddon>
          <InputGroupInput ref={search} placeholder="Filter by request, device or VM" value={query} onChange={(event) => void setQuery(event.target.value)} />
          <InputGroupAddon align="inline-end" className="max-sm:hidden">
            <Kbd>/</Kbd>
          </InputGroupAddon>
        </InputGroup>
        <ButtonGroup>
          {filterIds.map((id) => (
            <Button key={id} variant={filter === id ? "secondary" : "outline"} size="lg" className="h-9" aria-pressed={filter === id} onClick={() => setFilter(id)}>
              {logFilters[id].label}
              {id === "errors" && failures > 0 && <Badge variant="destructive">{failures}</Badge>}
            </Button>
          ))}
        </ButtonGroup>
        <Button variant="outline" size="lg" className="h-9" onClick={() => setPaused(paused ? null : traffic)}>
          <HugeiconsIcon icon={paused ? PlayIcon : PauseIcon} data-icon="inline-start" strokeWidth={1.75} />
          {paused ? "Resume" : "Pause"}
        </Button>
      </div>

      <Histogram events={shown} now={now} />

      <div className="grid grid-cols-[3px_4.75rem_1fr_4.5rem] gap-x-3 border-b px-4 py-2 text-xs text-muted-foreground sm:grid-cols-[3px_6.5rem_11rem_1fr_5rem]">
        <span />
        <span>Time</span>
        <span className="max-sm:hidden">Source</span>
        <span>Request</span>
        <span className="text-right">Duration</span>
      </div>

      <div className="relative min-h-0 flex-1">
        <div
          ref={list}
          className="h-full overflow-y-auto py-1 font-mono text-[12.5px]"
          onScroll={(event) => {
            const element = event.currentTarget;
            setAtBottom(element.scrollHeight - element.scrollTop - element.clientHeight < 24);
          }}
        >
          {rows.length === 0 && (
            <Empty className="h-full font-sans">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <HugeiconsIcon icon={File01Icon} strokeWidth={1.75} />
                </EmptyMedia>
                <EmptyTitle>{traffic.length === 0 ? "No requests yet" : "Nothing matches"}</EmptyTitle>
                <EmptyDescription>{traffic.length === 0 ? "Requests from T3 and VM work show up here as they happen." : "Try a different filter."}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
          {rows.map((row) => {
            const { last } = row;
            const failed = last.status === "error";
            const vm = last.vmId ? vms.get(last.vmId) : undefined;
            const provider = vm?.provider ?? last.provider;
            // Phones have no room for the source column, so what a line is about goes above it.
            const subject = vm?.name ?? provider;
            const device = last.clientId ? clients.get(last.clientId) : undefined;
            const average = row.count > 0 ? Math.round(row.totalMs / row.count) : 0;
            return (
              <div
                key={row.first.id}
                className={cn(
                  "grid grid-cols-[3px_4.75rem_1fr_4.5rem] items-center gap-x-3 px-4 py-[5px] hover:bg-muted/60 sm:grid-cols-[3px_6.5rem_11rem_1fr_5rem]",
                  failed && "bg-destructive/8 hover:bg-destructive/12",
                )}
              >
                <span className={cn("h-4 rounded-full", failed ? "bg-destructive" : kindBar[last.kind])} title={kindLabel[last.kind]} />
                <span className="text-muted-foreground tabular-nums">
                  {clock(last.at).slice(0, 8)}
                  <span className="max-sm:hidden">{clock(last.at).slice(8)}</span>
                </span>
                <span className="flex min-w-0 items-center gap-1.5 font-sans text-[13px] text-muted-foreground max-sm:hidden">
                  {subject ? (
                    <>
                      {provider && <ProviderLogo id={provider} className="size-4 rounded" />}
                      <span className="truncate">{subject}</span>
                    </>
                  ) : device ? (
                    <>
                      <HugeiconsIcon icon={LaptopIcon} className="size-4 shrink-0" strokeWidth={1.75} />
                      <span className="truncate">{device}</span>
                    </>
                  ) : (
                    <>
                      <Logo className="size-4 rounded" />
                      <span className="truncate">VM Bridge</span>
                    </>
                  )}
                </span>
                <span className={cn("flex min-w-0 items-center gap-2", failed ? "text-destructive" : "text-foreground")}>
                  {/* Phones wrap instead of cutting off, so a failure's reason stays readable. */}
                  <span className="min-w-0 break-words sm:truncate">
                    {subject && <span className="block font-sans text-[13px] text-muted-foreground sm:hidden">{subject}</span>}
                    {last.operation}
                    {last.reason && `: ${last.reason}`}
                  </span>
                  {row.count > 1 && (
                    <Badge variant="secondary" className="shrink-0 font-mono font-normal">
                      ×{row.count}
                    </Badge>
                  )}
                  {vm && device && <span className="truncate font-sans text-[13px] text-faint max-sm:hidden">from {device}</span>}
                </span>
                <span className={cn("text-right tabular-nums", last.durationMs === undefined ? "text-faint" : durationTone(last, row.maxMs))}>
                  {last.durationMs === undefined ? "" : row.count > 1 ? duration(average) : duration(last.durationMs)}
                </span>
              </div>
            );
          })}
        </div>
        {!atBottom && rows.length > 0 && (
          <Button
            variant="secondary"
            size="lg"
            className="absolute bottom-4 left-1/2 -translate-x-1/2 shadow-lg shadow-black"
            onClick={() => list.current?.scrollTo({ top: list.current.scrollHeight, behavior: "smooth" })}
          >
            <HugeiconsIcon icon={ArrowDown01Icon} data-icon="inline-start" strokeWidth={2} />
            Latest
          </Button>
        )}
      </div>
      <div className="flex items-center justify-between border-t px-4 py-2 text-xs text-muted-foreground">
        <span>
          {shown.length} {shown.length === 1 ? "event" : "events"}
          {shownFailures > 0 && `, ${shownFailures} failed`}
        </span>
        <span className="flex items-center gap-2">
          <span className={cn("size-2 rounded-full", paused ? "bg-faint" : "bg-success")} />
          {paused ? "Paused" : "Streaming"}
        </span>
      </div>
    </div>
  );
}
