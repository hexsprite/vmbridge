import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const traffic = { record: () => {}, refused: () => {} } as unknown as Traffic;
const unmeasured = { get: () => null, lastDisk: () => null };

type Message = [role: "user" | "assistant", text: string, at?: string];

/** A saved thread as T3 sends one: its messages as visible turn items. */
function projection(threadId: string, messages: Message[]) {
  const items = messages.map(([role, text, at = "2026-12-01T00:00:00.000Z"], index) => ({
    id: `${threadId}-i${index}`,
    type: `${role}_message`,
    messageId: `${threadId}-m${index}`,
    runId: `${threadId}-r${index}`,
    text,
    streaming: false,
    createdBy: "user",
    updatedAt: at,
  }));
  return {
    thread: { id: threadId, title: threadId },
    updatedAt: "2026-12-01T00:00:00.000Z",
    messages: messages.map(([role, text, at = "2026-12-01T00:00:00.000Z"], index) => ({ id: `${threadId}-m${index}`, role, text, createdAt: at })),
    turnItems: items,
    visibleTurnItems: items.map((item, position) => ({ position, visibility: "local", sourceThreadId: threadId, sourceItemId: item.id, item })),
  };
}

const row = (id: string, projectId: string, extra: Wire = {}) => ({
  id,
  projectId,
  title: id,
  archivedAt: null,
  updatedAt: "2026-12-01T00:00:00.000Z",
  lineage: { relationshipToParent: null },
  ...extra,
});

/** vm1 holds p1 and is awake when given a backend; vm2 holds p2 and sleeps with the saved threads it is given. */
function setup(options: { vm1?: Backend; saved?: Record<string, Message[]>; threads?: Wire[]; archived?: Wire[] }) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const [index, vmId] of ["vm1", "vm2"].entries()) {
    const n = index + 1;
    store.insertVm({ id: vmId, provider: "instabox", name: vmId, size: "4x8", state: vmId === "vm1" ? "ready" : "sleeping", createdAt: 0 });
    store.insertProject({ id: `p${n}`, url: `https://github.com/acme/app${n}.git`, branch: null, title: `app${n}`, createdAt: 0 });
    store.addProjectVm(`p${n}`, vmId);
    store.setCheckout(`p${n}`, vmId, `/workspace/app${n}`);
  }
  store.setThreadVm("t1", "vm1");
  store.saveSnapshot("vm1", "shell", { threads: [row("t1", "p1")], archivedThreads: [] });
  const saved = options.saved ?? {};
  for (const threadId of Object.keys(saved)) store.setThreadVm(threadId, "vm2");
  for (const [threadId, messages] of Object.entries(saved)) store.saveProjection(threadId, "vm2", null, null, projection(threadId, messages));
  const threads = options.threads ?? Object.keys(saved).map((threadId) => row(threadId, "p2"));
  store.saveSnapshot("vm2", "shell", { threads, archivedThreads: options.archived ?? [], snapshotSequence: 7 });
  const backends: Record<string, Backend | undefined> = { vm1: options.vm1 };
  const woken: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends[id],
    connected: () => Object.keys(backends).filter((id) => backends[id]),
    ensure: async (id: string) => {
      woken.push(id);
      return new Promise(() => {});
    },
    lease: () => () => {},
  }) as unknown as Fleet;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
  return { store, hub, woken, rpc: new Rpc(hub, {} as never, {} as never, traffic, () => false) };
}

/** An awake VM's T3 answering `orchestration.searchThreads` with `matches`. */
function liveVm(matches: Wire[]) {
  const requests: Wire[] = [];
  const backend = {
    call: async (tag: string, payload: Wire) => {
      requests.push({ tag, payload });
      return { matches };
    },
  } as unknown as Backend;
  return { backend, requests };
}

function client() {
  const sent: Wire[] = [];
  const rpcClient: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
  return { sent, rpcClient };
}

const request = (id: number, tag: string, payload: Wire = {}) => ({ _tag: "Request" as const, id, tag, payload });
const exitOf = (sent: Wire[], id: number) => sent.find((frame) => frame.requestId === id && frame._tag === "Exit")?.exit as Wire;
const valueOf = (sent: Wire[], id: number) => exitOf(sent, id).value as Wire;
const matchesOf = (sent: Wire[], id: number) => valueOf(sent, id).matches as Wire[];

describe("message search reaches sleeping VMs from their saved threads", () => {
  test("search across threads merges a sleeping VM's saved threads with the awake VMs' live hits, without waking it", async () => {
    const vm1 = liveVm([{ threadId: "t1", projectId: "p1", source: "assistant", snippet: "deploy", messageCreatedAt: null, quality: 0.8 }]);
    const { hub, rpc, woken } = setup({ vm1: vm1.backend, saved: { t2: [["user", "Please deploy the staging app"]] } });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "orchestration.searchThreads", { query: "deploy" }));
    expect(matchesOf(sent, 1).map((match) => match.threadId)).toEqual(["t2", "t1"]);
    expect(woken).toEqual([]);
    hub.close();
  });

  test("search across threads reads only the threads T3 would search, from the copy their own VM saved", async () => {
    const said: Message[] = [["user", "deploy the app"]];
    const { store, hub, rpc } = setup({
      saved: { t2: said, t3: said, t4: said, t6: said, t7: said },
      threads: [
        row("t2", "p2"),
        row("t3", "p2", { lineage: { relationshipToParent: "subagent" } }),
        row("t4", "p2", { lineage: { sideChat: true } }),
        row("t5", "p2"),
        row("t6", "p2", { handoff: { state: "departed" } }),
      ],
      archived: [row("t7", "p2", { archivedAt: "2026-12-02T00:00:00.000Z" })],
    });
    // vm1 saved t5 while it held it, but t5 is vm2's now.
    store.setThreadVm("t5", "vm2");
    store.saveProjection("t5", "vm1", null, null, projection("t5", said));
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "orchestration.searchThreads", { query: "deploy" }));
    await rpc.handle(rpcClient, request(2, "orchestration.searchThreads", { query: "deploy", projectIds: ["p1"] }));
    await rpc.handle(rpcClient, request(3, "orchestration.searchThreads", { query: "deploy", titlesOnly: true }));
    expect(matchesOf(sent, 1).map((match) => match.threadId)).toEqual(["t2"]);
    expect(matchesOf(sent, 2)).toEqual([]);
    expect(matchesOf(sent, 3)).toEqual([]);
    hub.close();
  });

  test("search across threads keeps each thread's best hit, ranks them as T3 does, and withholds webhook tokens", async () => {
    const { hub, rpc } = setup({
      saved: {
        t2: [["assistant", "The redeployment failed"]],
        t3: [
          ["assistant", "deploy failed", "2026-12-01T00:00:01.000Z"],
          ["user", "deploy again with https://bridge.example.com/api/hooks/abc/s3cretToken", "2026-12-01T00:00:00.000Z"],
        ],
      },
    });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "orchestration.searchThreads", { query: "deploy" }));
    await rpc.handle(rpcClient, request(2, "orchestration.searchThreads", { query: "deploy", limit: 1 }));
    expect(matchesOf(sent, 1)).toMatchObject([
      { threadId: "t3", projectId: "p2", source: "user", messageId: "t3-m1", hits: 2, snippet: "deploy again with https://bridge.example.com/api/hooks/abc/[withheld]" },
      { threadId: "t2", source: "assistant", hits: 1 },
    ]);
    expect(matchesOf(sent, 1)[0]!.quality).toBeGreaterThan(matchesOf(sent, 1)[1]!.quality as number);
    expect(matchesOf(sent, 2).map((match) => match.threadId)).toEqual(["t3"]);
    hub.close();
  });

  test("a cold search reaches older saved threads on the first request and notices updated copies", async () => {
    const saved = Object.fromEntries(Array.from({ length: 26 }, (_, n): [string, Message[]] => [`s${n}`, [["user", "deploy"]]]));
    const threads = Object.keys(saved).map((threadId, n) => row(threadId, "p2", { updatedAt: `2026-12-01T00:00:${String(n).padStart(2, "0")}.000Z` }));
    const { store, hub, rpc } = setup({ saved, threads });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "orchestration.searchThreads", { query: "deploy" }));
    expect(matchesOf(sent, 1)).toHaveLength(26);
    expect(matchesOf(sent, 1).some((match) => match.threadId === "s0")).toBe(true);

    store.saveProjection("s25", "vm2", null, "saved again", projection("s25", [["user", "roll back"]]));
    await rpc.handle(rpcClient, request(2, "orchestration.searchThreads", { query: "roll back" }));
    expect(matchesOf(sent, 2).map((match) => match.threadId)).toEqual(["s25"]);
    hub.close();
  });

  test("interrupting a cold search prevents a late result and leaves the socket usable", async () => {
    const saved = Object.fromEntries(Array.from({ length: 30 }, (_, n): [string, Message[]] => [`s${n}`, [["user", "deploy"]]]));
    const { hub, rpc, woken } = setup({ saved });
    const { sent, rpcClient } = client();
    const pending = rpc.handle(rpcClient, request(1, "orchestration.searchThreads", { query: "deploy" }));
    await rpc.handle(rpcClient, { _tag: "Interrupt", requestId: 1 });
    await pending;
    expect(sent).toEqual([]);
    expect(rpcClient.cancels.size).toBe(0);
    await rpc.handle(rpcClient, request(2, "orchestration.searchThreads", { query: "deploy", limit: 1 }));
    expect(matchesOf(sent, 2)).toHaveLength(1);
    expect(woken).toEqual([]);
    hub.close();
  });

  test("find in a sleeping VM's thread answers from its saved copy, without waking it", async () => {
    const { hub, rpc, woken } = setup({ saved: { t2: [["user", "deploy it"], ["assistant", "Deployed. The deploy took 3 minutes."]] } });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "orchestration.searchThread", { threadId: "t2", query: "deploy" }));
    expect(valueOf(sent, 1)).toMatchObject({ totalMatches: 3, activeIndex: 0, match: { entryId: "t2-m0", occurrence: 0 } });
    expect(woken).toEqual([]);
    hub.close();
  });

  test("find streams in an archived saved thread, counts text as it reads, picks the hit a snippet shows, and wraps", async () => {
    const { hub, rpc, woken } = setup({
      saved: { t2: [["user", "deploy one, deploy two"], ["assistant", "See [the deploy notes](https://example.com/deploy) and `deploy.sh`"]] },
      threads: [],
      archived: [row("t2", "p2", { archivedAt: "2026-12-02T00:00:00.000Z" })],
    });
    const { sent, rpcClient } = client();
    const start = { entryId: "t2-m0", occurrence: 0, near: { before: "one, ", after: " two" } };
    await rpc.handle(rpcClient, request(1, "orchestration.searchThreadStream", { threadId: "t2", query: "deploy", start }));
    expect(sent.filter((frame) => frame.requestId === 1)).toEqual([
      {
        _tag: "Chunk",
        requestId: 1,
        values: [
          {
            snapshotSequence: 7,
            totalMatches: 4,
            activeIndex: 1,
            match: { entryId: "t2-m0", runId: "t2-r0", occurrence: 1 },
            navigation: [
              { entryId: "t2-m0", runId: "t2-r0", startIndex: 0, count: 2 },
              { entryId: "t2-m1", runId: "t2-r1", startIndex: 2, count: 2 },
            ],
          },
        ],
      },
      { _tag: "Exit", requestId: 1, exit: { _tag: "Success", value: null } },
    ]);
    // Next from the last hit wraps to the first.
    await rpc.handle(rpcClient, request(2, "orchestration.searchThread", { threadId: "t2", query: "deploy", start: { entryId: "t2-m1", occurrence: 1 }, offset: 1 }));
    expect(valueOf(sent, 2)).toMatchObject({ activeIndex: 0, match: { entryId: "t2-m0", occurrence: 0 } });
    expect(woken).toEqual([]);
    hub.close();
  });

  test("find in a sleeping VM's thread with no saved copy reports T3's error instead of waking it", async () => {
    const { store, hub, rpc, woken } = setup({ threads: [row("t2", "p2")] });
    store.setThreadVm("t2", "vm2");
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "orchestration.searchThread", { threadId: "t2", query: "deploy" }));
    expect(exitOf(sent, 1)).toMatchObject({ _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2SearchThreadError" } }] });
    expect(woken).toEqual([]);
    hub.close();
  });
});
