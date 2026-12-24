import { expect, test } from "bun:test";
import type { ProjectInfo, SessionActivity, VmInfo, VmSession } from "@vmbridge/contracts";
import { canMove, canSleep, canWake, costNow, fleetCost, interrupts, nextAction, restartInterrupts, startAction, unusedVms, vmFilters, vmRank, vmStatus, vmSubtitle, vmTitle, startLabel, works } from "./vm-status.ts";

const now = 1_800_000_000_000;
const min = 60_000;
const session = (title: string, state: SessionActivity["state"], minutesAgo: number | null = null): VmSession => ({
  threadId: title,
  title,
  projectId: "p1",
  model: null,
  agent: null,
  activity: { state, since: minutesAgo === null ? null : now - minutesAgo * min },
  updatedAt: new Date(now - (minutesAgo ?? 0) * min).toISOString(),
  pullRequest: null,
});
const vm = (over: Partial<VmInfo>): VmInfo => ({
  id: "a",
  name: "vm-a",
  named: false,
  provider: "boat",
  providerLabel: "Boat",
  sandboxId: "sb",
  providerPage: null,
  size: "4x8",
  sizeLabel: "4 vCPU, 8 GB",
  reason: null,
  existingMachine: false,
  state: "ready",
  error: null,
  createdAt: 0,
  lastActivityAt: now,
  lastConnectedAt: now - 60 * min,
  lastSleptAt: null,
  idleMinutes: 5,
  sleepWhenDone: false,
  sleepsAt: now + 2 * min,
  projects: ["p1"],
  sessions: [],
  openCodeSessions: [],
  t3Version: null,
  updatePending: false,
  t3Update: null,
  stats: null,
  peak: null,
  skillsPending: false,
  problem: null,
  spotRisk: null,
  progress: null,
  fullDisk: null,
  move: null,
  movedTo: null,
  movingFrom: null,
  cost: { hourly: 0.036, diskOnly: false, month: { amount: 1, partial: false } },
  ...over,
});
const busy = (...sessions: VmSession[]) => vm({ state: "busy", sleepsAt: null, sessions });
const status = (over: VmInfo) => {
  const { label, detail } = vmStatus(over, now);
  return [label, detail];
};

test("a VM that waits for the user says so, since when and for what, even while another thread works", () => {
  expect(status(busy(session("Fix the cart", "working", 4), session("Move the API", "approval", 9 * 60)))).toEqual(["Waiting for you, 9 h", "Approve “Move the API”"]);
  // The longest wait first. One T3 gave no time for has none to show.
  expect(status(busy(session("New", "approval", 3), session("Old", "input", 50)))).toEqual(["Waiting for you, 50 min", "Answer “Old”"]);
  expect(status(busy(session("Move the API", "approval")))).toEqual(["Waiting for you", "Approve “Move the API”"]);
});

test("a working VM names its longest running thread", () => {
  expect(status(busy(session("B", "working", 4), session("A", "starting", 1), session("C", "done", 90)))).toEqual(["Working, 4 min", "B, and 1 more"]);
  expect(status(busy(session("B", "working", 0)))).toEqual(["Working", "B"]);
  // Busy with something T3 does not list as a session, such as a thread moving away.
  expect(status(busy())).toEqual(["Working", null]);
});

test("an idle VM counts down to its sleep, and one a command holds awake does not", () => {
  expect(status(vm({ sessions: [session("Old", "done", 90), session("New", "done", 3)] }))).toEqual(["Idle, sleeps in 2 min", "New"]);
  expect(status(vm({ sleepsAt: now - min }))).toEqual(["Idle, sleeps soon", null]);
  expect(status(vm({ sleepsAt: null }))).toEqual(["In use", "A command or request is running"]);
  expect(status(vm({ problem: "Could not write the sign-ins.", sessions: [session("New", "done", 3)] }))[1]).toBe("Could not write the sign-ins.");
});

test("a VM asked to sleep when done says so until it sleeps, and offers to take that back", () => {
  const asked = { ...busy(session("Fix the cart", "working", 4)), sleepWhenDone: true };
  expect(status(asked)).toEqual(["Working, 4 min, then sleeps", "Fix the cart"]);
  expect(nextAction(asked)).toBe("cancel-sleep");
  // Its turn ended, and a task it started goes on.
  expect(status({ ...vm({ sessions: [session("Deploy", "waiting")] }), sleepWhenDone: true })[0]).toBe("Finishing, then sleeps");
  // The user's answer is still what it needs first.
  expect(status({ ...busy(session("Move the API", "approval", 9)), sleepWhenDone: true })[0]).toBe("Waiting for you, 9 min");
});

test("only work that ends by itself is worth waiting for", () => {
  expect([busy(session("A", "working")), busy(), vm({ sleepsAt: null }), vm({ sessions: [session("A", "waiting")] })].map(works)).toEqual([true, true, true, true]);
  // An unanswered question can take days, and a failed VM cannot say when it is done.
  expect([busy(session("A", "approval")), vm({}), vm({ state: "error", sessions: [session("A", "working")] })].map(works)).toEqual([false, false, false]);
});

test("sleeping, starting and failed VMs", () => {
  // A thread that was waiting when the VM went to sleep does not make it wait for the user: it costs nothing to leave.
  const asleep = vm({ state: "sleeping", sleepsAt: null, lastSleptAt: now - 3 * 24 * 60 * min, sessions: [session("Old", "approval", 9)] });
  expect(status(asleep)).toEqual(["Asleep, 3 d", "Old"]);
  expect(vmFilters["needs-you"].match(asleep)).toBe(false);
  expect(status(vm({ state: "provisioning", projects: [] }))).toEqual(["Creating", "No repository yet"]);
  expect(status(vm({ state: "provisioning", existingMachine: true }))[0]).toBe("Starting");
  const steps = [{ name: "Waiting for Boat", startedAt: now - min }, { name: "Preparing the VM", startedAt: now }];
  expect(status(vm({ state: "starting", progress: { steps, usualMs: null }, sessions: [session("Old", "done", 3)] }))).toEqual(["Starting", "Preparing the VM"]);
  expect(status(vm({ state: "error", error: "No room.", lastConnectedAt: null }))).toEqual(["Failed to start", "No room."]);
  // It was awake, as after a sleep the provider refused.
  expect(status(vm({ state: "error", error: "No answer." }))).toEqual(["Failed", "No answer."]);
});

test("VMs that need the user come first, then the awake ones, whether they work or not", () => {
  const vms = [vm({ id: "asleep", state: "sleeping" }), vm({ id: "idle" }), busy(session("A", "working")), vm({ id: "failed", state: "error" }), busy(session("A", "input"))];
  expect(vms.map(vmRank)).toEqual([3, 2, 2, 1, 0]);
  expect(vms.map(vmFilters["needs-you"].match)).toEqual([false, false, false, true, true]);
  expect(vms.map(vmFilters.awake.match)).toEqual([false, true, true, false, true]);
});

test("sleep would interrupt running and waiting threads, and nothing on an idle VM", () => {
  expect(interrupts(busy(session("Fix the cart", "working"), session("Move the API", "approval"), session("Old", "done")), "storefront")).toEqual([
    "“Fix the cart” is still running on storefront.",
    "“Move the API” is waiting for your answer on storefront.",
  ]);
  expect(interrupts(vm({ sessions: [session("Old", "done", 3)] }), "storefront")).toEqual([]);
  // Background work does not hold the VM awake, but a sleep still ends it.
  expect(interrupts(vm({ sessions: [session("Deploy", "waiting")] }), "storefront")).toEqual(["“Deploy” is still running on storefront."]);
  expect(interrupts(vm({ sleepsAt: null }), "storefront")).toEqual(["Something is still running on storefront."]);
  expect(interrupts(vm({ state: "sleeping", sessions: [session("Old", "working")] }), "storefront")).toEqual([]);
  // Its connection dropped mid-turn, and the turn may go on.
  expect(interrupts(vm({ state: "error", sessions: [session("Fix the cart", "working")] }), "storefront")).toEqual(["“Fix the cart” is still running on storefront."]);
});

test("restarting T3 interrupts its threads, and nothing in OpenCode or a terminal", () => {
  expect(restartInterrupts(busy(session("Fix the cart", "working"), session("Old", "done")), "storefront")).toEqual(["“Fix the cart” is still running on storefront."]);
  const openCode = { id: "o", title: "Port the CLI", activity: { state: "working", since: null }, updatedAt: now } as VmInfo["openCodeSessions"][number];
  expect(restartInterrupts(vm({ state: "busy", sleepsAt: null, openCodeSessions: [openCode] }), "storefront")).toEqual([]);
});

test("a failed VM offers what helps: sleep when it may still run, a new try when it has a disk or was never made", () => {
  const failed = (over: Partial<VmInfo>) => vm({ state: "error", ...over });
  expect(nextAction(failed({}))).toBe("sleep");
  expect(startLabel(failed({}))).toBe("Wake");
  expect(nextAction(failed({ lastSleptAt: now }))).toBe("wake");
  expect(startLabel(failed({ lastSleptAt: now }))).toBe("Try again");
  const never = failed({ lastConnectedAt: null, sandboxId: null });
  expect([nextAction(never), startLabel(never)]).toEqual(["create", "Try again"]);
  // Its create is still under way.
  expect(startAction(vm({ state: "provisioning", sandboxId: null }))).toBeNull();
  expect(["ready", "busy", "sleeping", "starting"].map((state) => nextAction(vm({ state: state as VmInfo["state"] })))).toEqual(["sleep", "sleep", "wake", null]);
});

test("a VM the user named goes by that name, with its repositories below", () => {
  const projects = [{ id: "p1", title: "storefront", vmIds: ["b", "a"] }] as ProjectInfo[];
  const shown = (over: Partial<VmInfo>) => [vmTitle(vm(over), projects), vmSubtitle(vm(over), projects)];
  expect(shown({ name: "Checkout rewrite", named: true })).toEqual(["Checkout rewrite", "storefront 2"]);
  expect(shown({ name: "Scratch", named: true, projects: [] })).toEqual(["Scratch", null]);
  expect(shown({})).toEqual(["storefront 2", "vm-a"]);
  expect(shown({ projects: [] })).toEqual(["vm-a", null]);
});

test("a VM is named by its repositories, numbered from the second VM of the same one", () => {
  const project = (id: string, title: string, vmIds: string[]) => ({ id, title, vmIds }) as ProjectInfo;
  const projects = [project("p1", "storefront", ["a", "b"]), project("p2", "docs", ["b"])];
  expect(vmTitle(vm({}), projects)).toBe("storefront");
  expect(vmTitle(vm({ id: "b" }), projects)).toBe("storefront 2");
  expect(vmTitle(vm({ id: "b", projects: ["p1", "p2"] }), projects)).toBe("storefront, docs");
  expect(vmTitle(vm({ projects: [] }), projects)).toBe("vm-a");
});

test("a price VM Bridge does not know is never shown or added up as zero", () => {
  const cost = (hourly: number | null, diskOnly = false) => ({ hourly, diskOnly, month: { amount: 0, partial: false } });
  expect([cost(0.0342), cost(0.33), cost(0), cost(null), cost(0.001, true), cost(0.0004)].map(costNow)).toEqual(["$0.034/h", "$0.33/h", "Free", "Unknown", "Disk only", "<$0.001/h"]);
  expect(fleetCost([vm({ cost: cost(0.25) }), vm({ cost: cost(null) }), vm({ cost: cost(0.5) })])).toEqual({ hourly: 0.75, unknown: 1 });
});

test("VMs unused for 14 days are the ones to look at for deleting, most expensive first", () => {
  const day = 86_400_000;
  const now = 100 * day;
  const unused = (id: string, daysAgo: number, hourly: number | null, more: Partial<VmInfo> = {}) =>
    vm({ id, sandboxId: `box-${id}`, createdAt: 0, lastActivityAt: now - daysAgo * day, cost: { hourly, diskOnly: false, month: { amount: 0, partial: false } }, ...more });
  const listed = unusedVms(
    [
      unused("free", 20, 0),
      unused("unknown", 30, null),
      unused("disk", 14, 0.011),
      unused("recent", 13.9, 1),
      unused("awake", 15, 0.036, { state: "ready" }),
      // Never used since it was made, 100 days ago.
      unused("new", 0, 0.001, { lastActivityAt: null }),
      // The provider refused to create it, so there is nothing to pay for.
      unused("never", 40, 0, { sandboxId: null, state: "error" }),
    ],
    now,
  );
  expect(listed.map((entry) => entry.id)).toEqual(["awake", "disk", "new", "unknown", "free"]);
});

test("a VM that moves says how far it is, and the old one that it is only kept", () => {
  const move = { provider: "daytona", providerLabel: "Daytona", step: "copying", copied: { bytes: 43, total: 100 }, note: null } as const;
  const leaving = vm({ state: "starting", move });
  expect(vmStatus(leaving, now).label).toBe("Moving to Daytona, 43%");
  expect([canSleep(leaving), canWake(leaving), canMove(leaving), nextAction(leaving)]).toEqual([false, false, false, null]);
  // Once it failed, everything is as before.
  const failed = vm({ move: { ...move, step: "failed", copied: null, note: "It broke." } });
  expect([canSleep(failed), canMove(failed), status(failed)[0]]).toEqual([true, true, "Idle, sleeps in 2 min"]);
  const old = vm({ state: "sleeping", movedTo: "vm-a on Daytona", projects: [] });
  expect(status(old)).toEqual(["Old VM, asleep", "Moved to vm-a on Daytona"]);
  expect([canWake(old), canMove(old), nextAction(old)]).toEqual([false, false, "delete"]);
  expect(canMove(vm({ state: "sleeping", distrusted: { at: 1, held: [] } }))).toBe(false);
  // It would not sleep: neither a wake nor another try at creating it is offered.
  const awake = vm({ ...old, state: "error", lastConnectedAt: 2, lastSleptAt: 1 });
  expect([startAction(awake), nextAction(awake)]).toEqual([null, "sleep"]);
});
