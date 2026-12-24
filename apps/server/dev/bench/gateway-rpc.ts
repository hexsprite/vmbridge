/**
 * Times the gateway's hottest T3 RPC paths against a fleet with a large shell: 3 VMs, 6 projects and 1,200 thread rows
 * shaped like T3's (1,000 open, 200 archived). In memory, with no VM, network or provider.
 *
 *   bun apps/server/dev/bench/gateway-rpc.ts [--threads 1200] [--clients 25] [--json]
 *
 * - getThreadTitles: one `orchestration.getThreadTitles` read of 10 threads, answered by VM Bridge itself.
 * - shell read: the merged shell, as `GET /api/orchestration/shell` and `getArchivedShellSnapshot` read it.
 * - thread update fanout: a VM reports one `thread.updated`, and every client following the shell gets it, as text. They
 *   are sent changes at most twice a second (`shellEveryMs`), so most runs time the report alone.
 */
import { EventEmitter } from "node:events";
import { parseArgs } from "node:util";
import { openDatabase } from "../../src/bun/sqlite.ts";
import { Encryption } from "../../src/encryption.ts";
import type { Fleet } from "../../src/fleet.ts";
import { Hub } from "../../src/gateway/hub.ts";
import * as rpcModule from "../../src/gateway/rpc.ts";
import { Rpc, type RpcClient } from "../../src/gateway/rpc.ts";
import type { Row, Wire } from "../../src/gateway/types.ts";
import { Settings } from "../../src/settings.ts";
import { Store } from "../../src/store.ts";
import type { Traffic } from "../../src/traffic.ts";
import type { Backend, Frame } from "../../src/vm/backend.ts";

const { values: args } = parseArgs({
  options: { threads: { type: "string", default: "1200" }, clients: { type: "string", default: "25" }, json: { type: "boolean", default: false } },
});
const threadCount = Number(args.threads);
const clientCount = Number(args.clients);
const vmIds = ["vm1", "vm2", "vm3"];
const projectIds = ["p1", "p2", "p3", "p4", "p5", "p6"];

/** A thread row as a VM's T3 lists it in its shell. */
function threadRow(index: number, vmId: string, projectId: string, archived: boolean): Row {
  const at = new Date(Date.UTC(2026, 10, 1) + index * 60_000).toISOString();
  return {
    id: `thread-${String(index).padStart(5, "0")}-${vmId}`,
    projectId,
    title: `Fix the flaky upload retry in the attachments panel (${index})`,
    status: index % 7 === 0 ? "running" : "completed",
    activityRunStatus: index % 7 === 0 ? "running" : "completed",
    activeRunId: index % 7 === 0 ? `run-${index}` : null,
    latestRunId: `run-${index}`,
    latestRunStartedAt: at,
    latestRunCompletedAt: index % 7 === 0 ? null : at,
    activityRunStartedAt: at,
    createdAt: at,
    updatedAt: at,
    archivedAt: archived ? at : null,
    branch: `t3code/fix-upload-${index}`,
    worktreePath: `/workspace/.t3/worktrees/${projectId}/fix-upload-${index}`,
    providerInstanceId: index % 2 ? "codex" : "claudeAgent",
    modelSelection: { provider: index % 2 ? "codex" : "claudeAgent", model: index % 2 ? "gpt-5.5" : "claude-opus-5-5", options: { reasoningEffort: "high", fastMode: false } },
    runtimeMode: "full-access",
    interactionMode: "default",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    blockedOnThreadWait: false,
    pinnedAt: index % 50 === 0 ? at : null,
    snoozedUntil: null,
    settledAt: null,
    settledOverride: null,
    lastVisitedAt: at,
    latestUserMessageAt: at,
    latestMessagePreview: `Retry the upload when the socket drops mid-way, and see t3-thread://v2/env-${vmId}/thread-${index} for the earlier attempt.`,
    pullRequests: index % 3 === 0 ? [{ number: 1000 + index, url: `https://github.com/acme/app/pull/${1000 + index}`, state: "open", title: "Fix upload retry" }] : [],
    metadata: { labels: ["bug", "attachments"], source: "composer", envMode: "worktree" },
    parentThreadId: null,
    sourceThreadId: null,
    childCount: 0,
  };
}

function setup() {
  const store = new Store(openDatabase(":memory:"), new Encryption(new Uint8Array(32).fill(7)));
  for (const id of vmIds) {
    store.insertVm({ id, provider: "boxd", name: id, size: "2x8", state: "ready", createdAt: 0 });
    store.updateVm(id, { t3Token: `token-${id}` });
  }
  projectIds.forEach((id, index) => {
    store.insertProject({ id, url: `https://github.com/acme/${id}.git`, branch: null, title: id, createdAt: index });
    // Every other project is on two VMs.
    for (const vmId of index % 2 ? [vmIds[index % 3]!, vmIds[(index + 1) % 3]!] : [vmIds[index % 3]!]) {
      store.addProjectVm(id, vmId);
      store.setCheckout(id, vmId, `/workspace/${id}`);
    }
  });
  const shells = new Map(vmIds.map((vmId) => [vmId, { threads: [] as Row[], archivedThreads: [] as Row[], projects: [] as Row[] }]));
  for (const project of store.projects()) {
    for (const { vmId } of project.vms) shells.get(vmId)!.projects.push({ id: project.id, title: project.title, workspaceRoot: `/workspace/${project.id}`, scripts: [] });
  }
  for (let index = 0; index < threadCount; index++) {
    const project = store.projects()[index % projectIds.length]!;
    const vmId = project.vms[index % project.vms.length]!.vmId;
    const archived = index % 6 === 5;
    const shell = shells.get(vmId)!;
    (archived ? shell.archivedThreads : shell.threads).push(threadRow(index, vmId, project.id, archived));
  }
  for (const [vmId, shell] of shells) {
    store.saveSnapshot(vmId, "shell", { ...shell, snapshotSequence: 1 });
    store.saveSnapshot(vmId, "config", { environment: { environmentId: `env-${vmId}`, orchestrationProtocolVersion: 2 }, providers: [] });
  }
  const traffic = { record: () => {} } as unknown as Traffic;
  // Every VM counts as asleep, so the hub reads and fans out without asking a VM for anything.
  const fleet = Object.assign(new EventEmitter(), { backend: () => undefined, touch: () => {}, connected: () => [] }) as unknown as Fleet;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  return { store, hub, rpc, fleet, shells };
}

/** How the gateway's socket turns a frame into text. Read off the module, so the bench also runs on revisions before it. */
const frameText: (frame: Wire) => string = (rpcModule as { frameText?: (frame: Wire) => string }).frameText ?? JSON.stringify;

/** A client as the gateway's socket is: every frame it is sent becomes text. */
function client(id: string) {
  let bytes = 0;
  let frames = 0;
  const rpcClient: RpcClient = {
    clientId: id,
    cancels: new Map(),
    send: (frame) => {
      bytes += frameText(frame).length;
      frames++;
    },
    open: () => true,
  };
  return { rpcClient, stats: () => ({ bytes, frames }) };
}

/** Median and p95 of `runs` timed calls, in microseconds, after `warmup` untimed ones. */
async function time(runs: number, warmup: number, fn: (run: number) => unknown) {
  for (let run = 0; run < warmup; run++) await fn(run);
  const samples: number[] = [];
  for (let run = 0; run < runs; run++) {
    const started = performance.now();
    await fn(run);
    samples.push((performance.now() - started) * 1000);
  }
  samples.sort((a, b) => a - b);
  return { medianUs: samples[Math.floor(runs / 2)]!, p95Us: samples[Math.floor(runs * 0.95)]!, runs };
}

const results: Record<string, unknown> = {};

{
  const { rpc, shells } = setup();
  const reader = client("reader");
  const ids = [...shells.values()].flatMap((shell) => [...shell.threads, ...shell.archivedThreads]).filter((_, index) => index % 120 === 0).map((row) => row.id);
  let id = 0;
  results.getThreadTitles = await time(2000, 200, () =>
    rpc.handle(reader.rpcClient, { _tag: "Request", id: ++id, tag: "orchestration.getThreadTitles", payload: { threadIds: ids } }),
  );
}

{
  const { hub } = setup();
  results.shellRead = await time(500, 50, () => hub.shell());
}

{
  const { hub, rpc, shells } = setup();
  // A VM connects and its shell stream starts, as `Hub.attach` follows it.
  let report: (frame: Frame) => void = () => {};
  const backend = {
    call: async (tag: string) => (tag === "server.getConfig" ? { environment: { environmentId: "env-vm1", orchestrationProtocolVersion: 2 }, providers: [] } : {}),
    request: (tag: string, _payload: unknown, handler: (frame: Frame) => void) => {
      if (tag === "orchestration.subscribeShell") report = handler;
      return () => {};
    },
  } as unknown as Backend;
  await hub.fleet.onConnect("vm1", backend);
  const clients = Array.from({ length: clientCount }, (_, index) => client(`c${index}`));
  for (const [index, { rpcClient }] of clients.entries()) {
    await rpc.handle(rpcClient, { _tag: "Request", id: index, tag: "orchestration.subscribeShell", payload: { requestCompletionMarker: true } });
  }
  const rows = shells.get("vm1")!.threads;
  let sequence = 10;
  const update = (run: number) => {
    const thread: Wire = { ...rows[run % rows.length]!, updatedAt: new Date(Date.now() + run).toISOString(), title: `Renamed ${run}` };
    report({ _tag: "Chunk", requestId: "1", values: [{ kind: "thread.updated", thread, location: "active", sequence: ++sequence }] });
  };
  const before = clients[0]!.stats();
  results.threadUpdateFanout = { ...(await time(100, 10, update)), clients: clientCount };
  const after = clients[0]!.stats();
  (results.threadUpdateFanout as Wire).bytesPerClientFrame = Math.round((after.bytes - before.bytes) / (after.frames - before.frames));
  // The same update with nobody following the shell: what the VM's report alone costs.
  for (const { rpcClient } of clients) for (const cancel of rpcClient.cancels.values()) cancel();
  results.threadUpdateNoClients = await time(100, 10, update);
}

const meta = { threads: threadCount, clients: clientCount, bun: Bun.version, platform: `${process.platform}-${process.arch}` };
if (args.json) console.log(JSON.stringify({ meta, results }));
else {
  console.log(`gateway RPC bench: ${threadCount} threads on ${vmIds.length} VMs, ${clientCount} shell clients, bun ${Bun.version}`);
  for (const [name, value] of Object.entries(results)) {
    const { medianUs, p95Us, runs, ...rest } = value as { medianUs: number; p95Us: number; runs: number };
    const extra = Object.entries(rest).map(([key, item]) => `${key}=${item}`).join(" ");
    console.log(`  ${name.padEnd(24)} median ${medianUs.toFixed(1).padStart(10)} us   p95 ${p95Us.toFixed(1).padStart(10)} us   (${runs} runs) ${extra}`);
  }
}
