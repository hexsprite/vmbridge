import type { ProjectInfo, SessionActivity, VmCost, VmInfo } from "@vmbridge/contracts";

type StatusKind = "needs-you" | "failed" | "working" | "idle" | "starting" | "asleep";

export interface VmStatus {
  kind: StatusKind;
  /** Such as "Waiting for you, 9 h" or "Idle, sleeps in 2 min". */
  label: string;
  /** What it is about: a thread, an error, or what holds the VM awake. */
  detail: string | null;
}

interface Session {
  title: string;
  activity: SessionActivity;
  updatedAt: number;
}

const threadsOf = (vm: VmInfo): Session[] => vm.sessions.map(({ title, activity, updatedAt }) => ({ title, activity, updatedAt: updatedAt ? Date.parse(updatedAt) : 0 }));
const sessionsOf = (vm: VmInfo): Session[] => [...threadsOf(vm), ...vm.openCodeSessions];

const asksUser = ({ activity }: Session) => activity.state === "approval" || activity.state === "input";
const runs = ({ activity }: Session) => activity.state === "working" || activity.state === "starting" || activity.state === "waiting";

export const isAwake = (vm: VmInfo) => vm.state === "ready" || vm.state === "busy";

/** It failed while awake, as when its provider refused to stop it, so it may still run, and bill. */
const mayStillRun = (vm: VmInfo) => vm.state === "error" && (vm.lastConnectedAt ?? 0) > (vm.lastSleptAt ?? 0);

/** Awake with no idle timer: a terminal command, a clone or another request holds it. */
const inUse = (vm: VmInfo) => vm.state === "ready" && vm.sleepsAt === null;

/** "4 min", "9 h" or "6 d". Null under a minute, or when the start is not known. */
function span(since: number | null, now: number) {
  if (since === null) return null;
  const minutes = Math.floor((now - since) / 60_000);
  if (minutes < 1) return null;
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / 1440)} d`;
}

const timed = (label: string, since: number | null, now: number) => [label, span(since, now)].filter(Boolean).join(", ");

/** The session that has been in its state longest. One with no known start comes last. */
const longest = (sessions: Session[]) => sessions.toSorted((a, b) => (a.activity.since ?? Infinity) - (b.activity.since ?? Infinity))[0];

/** Memory nearly full, or tasks waiting on it. */
function highMemory({ stats }: VmInfo) {
  if (!stats?.highMemory) return null;
  const gb = (bytes: number) => Number((bytes / 2 ** 30).toFixed(1));
  return stats.memory ? `High memory, ${gb(stats.memory.used)} of ${gb(stats.memory.total)} GB` : "High memory";
}

/** On its way to another provider. The server refuses to put it to sleep, wake it or delete it until that ends. */
export const moving = ({ move }: VmInfo) => move !== null && move.step !== "failed" && move.step !== "done";

/** Whether it can move now. */
export const canMove = (vm: VmInfo) => !vm.distrusted && vm.sandboxId !== null && !vm.movedTo && !vm.movingFrom && !moving(vm) && vm.state !== "provisioning";

const quoted = (title: string) => `“${title}”`;

/** Why a VM is in its state. The list, the canvas and the details all show this. */
export function vmStatus(vm: VmInfo, now: number): VmStatus {
  const sessions = sessionsOf(vm);
  // What a VM on its way up does right now.
  const step = vm.progress?.steps.at(-1)?.name;
  const latest = sessions.toSorted((a, b) => b.updatedAt - a.updatedAt)[0]?.title ?? (vm.projects.length === 0 ? "No repository yet" : null);
  if (vm.move && moving(vm)) {
    const { copied, providerLabel } = vm.move;
    const share = copied?.total ? `, ${Math.floor((copied.bytes / copied.total) * 100)}%` : "";
    return { kind: "starting", label: `Moving to ${providerLabel}${share}`, detail: latest };
  }
  if (vm.movingFrom && vm.state !== "error") return { kind: "starting", label: "Being filled", detail: `${vm.movingFrom} is moving here` };
  if (vm.movedTo && vm.state === "sleeping") return { kind: "asleep", label: "Old VM, asleep", detail: `Moved to ${vm.movedTo}` };
  switch (vm.state) {
    case "provisioning":
      // A VM on a machine the user already has (AWS) is started, never created.
      return { kind: "starting", label: vm.existingMachine ? "Starting" : "Creating", detail: step ?? latest };
    case "starting":
      return { kind: "starting", label: "Starting", detail: step ?? latest };
    case "error":
      return { kind: "failed", label: mayStillRun(vm) ? "Failed" : "Failed to start", detail: vm.error };
    case "gone":
      return { kind: "failed", label: "Gone", detail: vm.error };
    case "sleeping":
      return { kind: "asleep", label: timed("Asleep", vm.lastSleptAt, now), detail: vm.problem ?? latest };
  }
  const asking = longest(sessions.filter(asksUser));
  if (asking) {
    const verb = asking.activity.state === "input" ? "Answer" : "Approve";
    return { kind: "needs-you", label: timed("Waiting for you", asking.activity.since, now), detail: `${verb} ${quoted(asking.title)}` };
  }
  const then = vm.sleepWhenDone ? ", then sleeps" : "";
  if (vm.state === "busy") {
    const running = sessions.filter(runs);
    const first = longest(running);
    return {
      kind: "working",
      label: timed("Working", first?.activity.since ?? null, now) + then,
      detail: first ? (running.length > 1 ? `${first.title}, and ${running.length - 1} more` : first.title) : null,
    };
  }
  if (inUse(vm)) return { kind: "working", label: `In use${then}`, detail: "A command or request is running" };
  // Its background tasks still run, or the next check is seconds away.
  if (then) return { kind: "working", label: "Finishing, then sleeps", detail: latest };
  const minutes = Math.ceil(((vm.sleepsAt ?? now) - now) / 60_000);
  return { kind: "idle", label: minutes > 0 ? `Idle, sleeps in ${minutes} min` : "Idle, sleeps soon", detail: vm.problem ?? highMemory(vm) ?? latest };
}

/** The user has to do something before it can go on. */
export const needsYou = (vm: VmInfo) => vm.state === "error" || (isAwake(vm) && sessionsOf(vm).some(asksUser));

export const vmFilters = {
  all: { label: "All", match: () => true },
  "needs-you": { label: "Needs you", match: needsYou },
  awake: { label: "Awake", match: isAwake },
  asleep: { label: "Asleep", match: (vm) => vm.state === "sleeping" },
} satisfies Record<string, { label: string; match: (vm: VmInfo) => boolean }>;

export type VmFilter = keyof typeof vmFilters;

/** The name the user gave it, or its repositories, numbered when several VMs hold the same one. A VM without any goes by its own name. */
export function vmTitle(vm: VmInfo, projects: ProjectInfo[]) {
  const own = projects.filter((project) => vm.projects.includes(project.id));
  if (vm.named || own.length === 0) return vm.name;
  const names = own.map((project) => project.title).join(", ");
  const place = own.length === 1 ? own[0]!.vmIds.indexOf(vm.id) + 1 : 0;
  return place > 1 ? `${names} ${place}` : names;
}

/** What tells the VM apart below its title: its own name, or the repositories of one the user named. */
export function vmSubtitle(vm: VmInfo, projects: ProjectInfo[]) {
  if (vm.named) return vmTitle({ ...vm, named: false, name: "" }, projects) || null;
  return vmTitle(vm, projects) === vm.name ? null : vm.name;
}

/** Waiting VMs first, then failed, then awake, then asleep. By name within each, so a VM that starts or stops working keeps its place. */
export function vmRank(vm: VmInfo) {
  if (vm.state === "error") return 1;
  if (needsYou(vm)) return 0;
  return vm.state === "sleeping" ? 3 : 2;
}

const unfinished = (sessions: Session[], title: string) =>
  sessions.flatMap((session) => {
    if (asksUser(session)) return [`${quoted(session.title)} is waiting for your answer on ${title}.`];
    return runs(session) ? [`${quoted(session.title)} is still running on ${title}.`] : [];
  });

/** What restarting T3 on the VM would interrupt, one sentence each. OpenCode and other commands go on. */
export const restartInterrupts = (vm: VmInfo, title: string) => (isAwake(vm) ? unfinished(threadsOf(vm), title) : []);

/** What putting the VM to sleep would interrupt, one sentence each. Empty when nothing runs on it. */
export function interrupts(vm: VmInfo, title: string): string[] {
  if (!isAwake(vm) && !mayStillRun(vm)) return [];
  const lines = unfinished(sessionsOf(vm), title);
  if (lines.length === 0 && (vm.state === "busy" || inUse(vm))) return [`Something is still running on ${title}.`];
  return lines;
}

/** Something runs on it that ends by itself, unlike a question only the user can answer. */
export const works = (vm: VmInfo) => isAwake(vm) && (sessionsOf(vm).some(runs) || inUse(vm) || (vm.state === "busy" && !sessionsOf(vm).some(asksUser)));

/** Without a sandbox there is nothing to wake or put to sleep: the provider refused to create it. */
const failedWithSandbox = (vm: VmInfo) => vm.state === "error" && vm.sandboxId !== null;
export const canSleep = (vm: VmInfo) => !moving(vm) && (isAwake(vm) || failedWithSandbox(vm));
/** A sleep, or taking back one that waits for the VM's work. */
export const sleepAction = (vm: VmInfo): "sleep" | "cancel-sleep" | null => (!canSleep(vm) ? null : vm.sleepWhenDone ? "cancel-sleep" : "sleep");
export const canWake = (vm: VmInfo) => !vm.distrusted && !moving(vm) && !vm.movedTo && !vm.movingFrom && (vm.state === "sleeping" || failedWithSandbox(vm));
/** What brings up a VM that is not awake: a wake, or making it again when it was never created. */
export const startAction = (vm: VmInfo): "wake" | "create" | null => (canWake(vm) ? "wake" : vm.state === "error" && vm.sandboxId === null && !vm.distrusted ? "create" : null);
export const startLabel = (vm: VmInfo) => (vm.state === "error" && !mayStillRun(vm) ? "Try again" : "Wake");

/** Deleting a VM on a machine the user already has (AWS) keeps the machine, so it is a release. */
export const removeLabel = (vms: VmInfo[]) => (vms.length > 0 && vms.every((vm) => vm.existingMachine) ? "Release" : "Delete");

/** `sleep` and `restart` are refused while something runs on the VM. The `-now` ones are not, and `sleep-when-done` waits for it. */
export type VmAction = "sleep" | "sleep-now" | "sleep-when-done" | "cancel-sleep" | "restart" | "restart-now" | "wake" | "create" | "delete";

export const actionLabel = (action: NonNullable<ReturnType<typeof nextAction>> | "delete", vm: VmInfo) =>
  action === "delete" ? removeLabel([vm]) : action === "cancel-sleep" ? "Cancel sleep" : action === "wake" || action === "create" ? startLabel(vm) : "Sleep";

/** The one most useful thing to do with the VM now. Null while it starts. */
export function nextAction(vm: VmInfo) {
  if (vm.movedTo && vm.state === "sleeping") return "delete";
  return isAwake(vm) || mayStillRun(vm) ? sleepAction(vm) : startAction(vm);
}

const hourly = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 3 });

/** Such as "$0.034/h". */
export function costNow(cost: VmCost) {
  if (cost.diskOnly) return "Disk only";
  if (cost.hourly === null) return "Unknown";
  if (cost.hourly === 0) return "Free";
  return cost.hourly < 0.001 ? "<$0.001/h" : `${hourly.format(cost.hourly)}/h`;
}

/** What the fleet costs per hour now. `unknown` VMs have no known price and are not in `hourly`. */
export function fleetCost(vms: VmInfo[]) {
  const unknown = vms.filter((vm) => vm.cost.hourly === null).length;
  return { hourly: vms.reduce((total, vm) => total + (vm.cost.hourly ?? 0), 0), unknown };
}

const unusedMs = 14 * 86_400_000;
export const hoursPerMonth = 730;

const lastUsedAt = (vm: VmInfo) => vm.lastActivityAt ?? vm.createdAt;

/** VMs nobody used for 14 days that their provider still keeps. Most expensive first. */
export const unusedVms = (vms: VmInfo[], now = Date.now()) =>
  vms
    .filter((vm) => vm.sandboxId !== null && now - lastUsedAt(vm) >= unusedMs)
    .sort((a, b) => (b.cost.hourly ?? 0) - (a.cost.hourly ?? 0) || lastUsedAt(a) - lastUsedAt(b));
