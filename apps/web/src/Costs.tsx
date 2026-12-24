import { useEffect, useRef, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { Coins01Icon } from "@hugeicons/core-free-icons";
import type { Estimate, Overview, ProviderPricing, UsageReport, VmCost } from "@vmbridge/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { FieldError } from "@/components/ui/field";
import { useAction } from "@/hooks/use-action";
import { cn } from "@/lib/utils";
import { hoursPerMonth, isAwake, removeLabel, unusedVms, vmTitle } from "@/lib/vm-status";
import { ago, api, useTick } from "./api.ts";
import { ProviderLogo } from "./brand.tsx";
import { BudgetSection } from "./Budget.tsx";
import { Section } from "./Page.tsx";
import { Confirm } from "./Vms.tsx";

export const ranges = [
  { id: "month", label: "This month" },
  { id: "30d", label: "Last 30 days" },
] as const;

export type Range = (typeof ranges)[number]["id"];

export const rangeStart = (range: Range, now: number) => {
  if (range === "30d") return now - 30 * 86_400_000;
  const today = new Date(now);
  return new Date(today.getFullYear(), today.getMonth(), 1).getTime();
};

export function Costs({ overview, range }: { overview: Overview; range: Range }) {
  const [report, setReport] = useState<UsageReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Awake VMs add up while the page is open, and a VM waking or sleeping changes what counts.
  const tick = useTick(60_000);
  const fleet = overview.vms.map((vm) => `${vm.id}:${vm.state}`).join();

  useEffect(() => {
    let cancelled = false;
    const now = Date.now();
    api<UsageReport>(`/usage?from=${rangeStart(range, now)}&to=${now}`)
      .then((next) => !cancelled && (setReport(next), setError(null)))
      .catch((cause: Error) => !cancelled && setError(cause.message));
    return () => {
      cancelled = true;
    };
  }, [range, tick, fleet]);

  const added = overview.providers.map((provider) => provider.id);

  return (
    <>
      <BudgetSection budget={overview.budget} />
      {error && <FieldError>{error}</FieldError>}
      <UnusedVms overview={overview} />
      {report && <Report report={report} added={added} />}
    </>
  );
}

/** VMs nobody used for 14 days, with a way to delete each. Their prices are the VM list's. */
function UnusedVms({ overview }: { overview: Overview }) {
  const [asking, setAsking] = useState<{ id: string | null; open: boolean }>({ id: null, open: false });
  const opener = useRef<HTMLElement | null>(null);
  const remove = useAction();
  const unused = unusedVms(overview.vms);
  if (unused.length === 0) return null;
  return (
    <Section title="Unused for 14 days">
      <div className="flex flex-col rounded-xl border text-sm">
        {unused.map((vm) => {
          const title = vmTitle(vm, overview.projects);
          return (
            <div key={vm.id} className="flex items-center gap-3 border-b px-4 py-3 last:border-b-0">
              <ProviderLogo id={vm.provider} className="size-5" />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate font-medium">{title}</span>
                <span className="text-xs text-muted-foreground">
                  {title !== vm.name && `${vm.name}, `}used {ago(vm.lastActivityAt ?? vm.createdAt)}
                  {isAwake(vm) && ", still awake"}
                </span>
                <span className="tabular-nums sm:hidden">{monthlyPrice(vm.cost)}</span>
              </div>
              <span className="hidden shrink-0 text-right tabular-nums sm:inline">{monthlyPrice(vm.cost)}</span>
              <Button
                variant="destructive"
                size="sm"
                disabled={remove.busy}
                aria-label={`${removeLabel([vm])} ${vm.name}`}
                onClick={(event) => {
                  opener.current = event.currentTarget;
                  setAsking({ id: vm.id, open: true });
                }}
              >
                {removeLabel([vm])}
              </Button>
            </div>
          );
        })}
      </div>
      {remove.error && <FieldError>{remove.error}</FieldError>}
      <Confirm
        action="delete"
        open={asking.open}
        vms={unused.filter((vm) => vm.id === asking.id)}
        projects={overview.projects}
        onClose={() => setAsking((current) => ({ ...current, open: false }))}
        onClosed={() => opener.current?.focus({ preventScroll: true })}
        onConfirm={([vm]) => vm && void remove.run(() => api(`/vms/${vm.id}`, { method: "DELETE" }))}
      />
    </Section>
  );
}

function monthlyPrice({ hourly, diskOnly }: VmCost) {
  if (hourly === null) return "Price unknown";
  if (hourly === 0) return diskOnly ? "Disk only" : "Free";
  return `${money({ amount: hourly * hoursPerMonth, partial: false })} a month`;
}

function Report({ report, added }: { report: UsageReport; added: string[] }) {
  const awake = report.providers.reduce((total, provider) => total + provider.awakeMs, 0);
  const asleep = report.providers.reduce((total, provider) => total + provider.asleepMs, 0);
  // Providers in use first, then the rest. One that prices each VM on its own (AWS) has nothing to show until added.
  const prices = [...report.prices]
    .filter((price) => added.includes(price.provider) || price.sizes.some((size) => size.runningHourly !== null))
    .sort((a, b) => Number(added.includes(b.provider)) - Number(added.includes(a.provider)));
  const label = (id: string) => report.prices.find((price) => price.provider === id)?.label ?? nameFromId(id);

  return (
    <>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-3">
          <Tile label="Estimated spend" className="col-span-2 sm:col-span-1">
            {money(report.total)}
          </Tile>
          <Tile label="Awake">{hours(awake)}</Tile>
          <Tile label="Asleep">{hours(asleep)}</Tile>
        </div>
        <p className="text-xs text-muted-foreground">
          Estimate from each provider's published prices, at full use of each VM's size
          {report.vms.some((vm) => vm.machine) && ", or from the machine's own price on AWS and Vast.ai"}. Storage billed per GiB is not included
          {report.total.partial && ", and + marks time without a known price"}.
          {report.repos.length > 0 && " A VM's cost is split over its repositories and threads by the turns they ran."}
        </p>
        {report.elsewhere && (
          <p className="text-sm">
            {report.elsewhere.vms < report.vms.length && `For ${report.elsewhere.vms} of ${report.vms.length} VMs, `}
            {report.elsewhere.vms < report.vms.length ? "the" : "The"} same hours on {label(report.elsewhere.provider)} would cost about{" "}
            <strong className="font-semibold tabular-nums">{money({ amount: report.elsewhere.there, partial: false })}</strong> instead of{" "}
            <span className="tabular-nums">{money(report.elsewhere.current)}</span>. An estimate for the same vCPUs and memory, without plan fees.
          </p>
        )}
      </div>

      <div className="grid grid-cols-1 items-start gap-10 xl:grid-cols-2">
        {report.vms.length === 0 ? (
          <Empty className="border border-dashed xl:col-span-2">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <HugeiconsIcon icon={Coins01Icon} strokeWidth={1.75} />
              </EmptyMedia>
              <EmptyTitle>No VM time yet</EmptyTitle>
              <EmptyDescription>Awake and sleeping time shows here once a VM starts.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <Section title="Providers">
              <Rows
                head={["Provider", "Awake", "Asleep", "Estimate"]}
                rows={report.providers.map((provider) => ({
                  key: provider.provider,
                  cells: [
                    <span className="flex min-w-0 items-center gap-2">
                      <ProviderLogo id={provider.provider} className="size-5" />
                      <span className="truncate">{label(provider.provider)}</span>
                    </span>,
                    hours(provider.awakeMs),
                    hours(provider.asleepMs),
                    money(provider.estimate),
                  ],
                }))}
              />
            </Section>

            <Section title="VMs">
              <Bars
                rows={report.vms.map((vm) => ({
                  key: vm.vmId,
                  title: (
                    <>
                      {vm.name}
                      {vm.deleted && <Badge variant="secondary">Deleted</Badge>}
                    </>
                  ),
                  detail: `${label(vm.provider)}, ${vm.sizeLabel}, asleep ${hours(vm.asleepMs)}`,
                  value: vm.awakeMs,
                  figure: `${hours(vm.awakeMs)} awake`,
                  extra: money(vm.estimate),
                }))}
              />
            </Section>

            {report.repos.length > 0 && (
              <Section title="Repositories">
                <Bars
                  rows={report.repos.map((repo) => ({
                    key: repo.repo ?? "",
                    title: repo.repo ? <span className="truncate font-mono text-xs">{repo.repo}</span> : "No repository",
                    detail: repo.vms === 1 ? "1 VM" : `${repo.vms} VMs`,
                    value: repo.estimate.amount,
                    figure: `${hours(repo.awakeMs)} awake`,
                    extra: money(repo.estimate),
                  }))}
                />
              </Section>
            )}

            {report.threads.length > 0 && (
              <Section title="Most expensive threads">
                <Bars
                  rows={report.threads.map((thread) => ({
                    key: thread.threadId,
                    title: <span className="truncate">{thread.title ?? "Deleted thread"}</span>,
                    detail: thread.repo ?? "No repository",
                    value: thread.estimate.amount,
                    figure: thread.turns === 1 ? "1 turn" : `${thread.turns} turns`,
                    extra: money(thread.estimate),
                  }))}
                />
              </Section>
            )}
          </>
        )}

        {report.snapshots.length > 0 && (
          <Section title="Snapshots">
            <Rows
              head={["Provider", "Kind", "Count", "Kept"]}
              rows={report.snapshots.map((snapshot) => ({
                key: `${snapshot.provider}:${snapshot.kind}`,
                cells: [
                  <span className="flex min-w-0 items-center gap-2">
                    <ProviderLogo id={snapshot.provider} className="size-5" />
                    <span className="truncate">{label(snapshot.provider)}</span>
                  </span>,
                  snapshot.kind === "base" ? "Base" : "Sleep",
                  String(snapshot.count),
                  days(snapshot.heldMs),
                ],
              }))}
            />
          </Section>
        )}
      </div>

      <Section title="Prices">
        <div className="grid items-start gap-4 xl:grid-cols-2">
          {prices.map((price) => (
            <PriceCard key={price.provider} price={price} />
          ))}
        </div>
      </Section>
    </>
  );
}

export function Tile({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={cn("flex flex-col gap-1 rounded-xl border p-4", className)}>
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-xl font-semibold tabular-nums">{children}</span>
    </div>
  );
}

/** A small table: the first column takes the room, the rest are right-aligned figures. */
export function Rows({ head, rows }: { head: string[]; rows: { key: string; cells: React.ReactNode[] }[] }) {
  const grid = "grid items-center gap-x-4 sm:gap-x-8";
  const columns = { gridTemplateColumns: `minmax(0,1fr) repeat(${head.length - 1}, minmax(0,auto))` };
  return (
    <div className="flex flex-col rounded-xl border text-sm">
      <div className={cn(grid, "border-b px-4 py-2 text-xs text-muted-foreground")} style={columns}>
        {head.map((cell, index) => (
          <span key={cell} className={cn(index > 0 && "text-right")}>
            {cell}
          </span>
        ))}
      </div>
      {rows.map((row) => (
        <div key={row.key} className={cn(grid, "border-b px-4 py-2.5 last:border-b-0")} style={columns}>
          {row.cells.map((cell, index) => (
            <span key={index} className={cn(index > 0 && "text-right tabular-nums", index === 0 && "min-w-0")}>
              {cell}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Rows with a bar for each one's share of the largest. */
export function Bars({ rows }: { rows: { key: string; title: React.ReactNode; detail: string; value: number; figure: string; extra?: React.ReactNode }[] }) {
  const max = Math.max(1, ...rows.map((row) => row.value));
  return (
    <div className="flex flex-col gap-4">
      {rows.map((row) => (
        <div key={row.key} className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="flex min-w-0 items-center gap-2 font-medium">{row.title}</span>
            <span className="shrink-0 tabular-nums">{row.extra ?? row.figure}</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-primary" style={{ width: `${(row.value / max) * 100}%` }} />
          </div>
          <div className="flex justify-between gap-3 text-xs text-muted-foreground">
            <span className="truncate">{row.detail}</span>
            {row.extra !== undefined && <span className="shrink-0 tabular-nums">{row.figure}</span>}
          </div>
        </div>
      ))}
    </div>
  );
}

function PriceCard({ price }: { price: ProviderPricing }) {
  return (
    <div className="flex flex-col gap-4 rounded-xl border p-4">
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center gap-2.5 font-medium">
          <ProviderLogo id={price.provider} />
          {price.label}
        </span>
        <a href={price.source} target="_blank" rel="noreferrer" className="shrink-0 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
          Prices as of {day(price.asOf)}
        </a>
      </div>
      {/* Providers that price each VM on its own (AWS) have no prices by size. */}
      {price.sizes.some((size) => size.runningHourly !== null) && (
        <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-4 gap-y-2 text-sm sm:gap-x-8">
          <span className="text-xs text-muted-foreground">Size</span>
          <span className="text-right text-xs text-muted-foreground">Running</span>
          <span className="text-right text-xs text-muted-foreground">Asleep</span>
          {price.sizes.map((size) => (
            <div key={size.size} className="contents">
              <span className="min-w-0">{size.label}</span>
              <span className="text-right tabular-nums">{rate(size.runningHourly)}</span>
              <span className={cn("text-right tabular-nums", size.asleepHourly === null && "text-muted-foreground")}>{rate(size.asleepHourly)}</span>
            </div>
          ))}
        </div>
      )}
      <dl className="grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-[7rem_minmax(0,1fr)]">
        <dt className="text-muted-foreground">Storage</dt>
        <dd>
          {price.storageGibMonth === null
            ? "Included or not published"
            : `${unitPrice(price.storageGibMonth)} per GiB-month`}
        </dd>
        <dt className="text-muted-foreground">Asleep</dt>
        <dd>{price.sleeping}</dd>
        <dt className="text-muted-foreground">Snapshots</dt>
        <dd>{price.snapshots}</dd>
        <dt className="text-muted-foreground">Plans</dt>
        <dd>{price.plans}</dd>
        {price.caveat && (
          <>
            <dt className="text-muted-foreground">Note</dt>
            <dd>{price.caveat}</dd>
          </>
        )}
      </dl>
    </div>
  );
}

export function hours(ms: number) {
  const minutes = ms / 60_000;
  if (minutes < 60) return `${Math.round(minutes)} min`;
  const value = minutes / 60;
  return `${value < 100 ? value.toFixed(1) : Math.round(value)} h`;
}

export function days(ms: number) {
  const value = ms / 86_400_000;
  return value < 1 ? hours(ms) : `${value.toFixed(1)} d`;
}

/** For a provider VM Bridge no longer supports, whose usage history stays. */
export const nameFromId = (id: string) => id[0]!.toUpperCase() + id.slice(1);

export function money({ amount, partial }: Estimate) {
  const format = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const text = amount > 0 && amount < 0.01 ? `<${format.format(0.01)}` : format.format(amount);
  return partial ? `${text} +` : text;
}

/** Small unit prices keep enough digits to tell providers apart. */
const unitPrice = (amount: number) => new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumSignificantDigits: 3 }).format(amount);

/** A price per hour. Null: not published. */
function rate(hourly: number | null) {
  if (hourly === null) return "Unknown";
  return hourly === 0 ? "Free" : `${unitPrice(hourly)}/h`;
}

const day = (date: string) => new Date(`${date}T00:00:00`).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
