import { afterEach, describe, expect, test } from "bun:test";
import type { NotificationKind, TrafficEvent } from "@vmbridge/contracts";
import { openBridge } from "../src/bridge.ts";
import { bunPasswords } from "../src/bun/password.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Wire } from "../src/gateway/types.ts";
import { threadAlert } from "../src/notifications.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Received {
  path: string;
  authorization: string | null;
  body: Wire;
}

/** A local ntfy, Slack or webhook server. `answer` decides each answer, by how many requests came before. */
function standIn(answer: (index: number) => Response | Promise<Response> = () => new Response("ok")) {
  const received: Received[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      received.push({ path: pathname + search, authorization: request.headers.get("authorization"), body: (await request.json()) as Wire });
      return answer(received.length - 1);
    },
  });
  cleanups.push(() => void server.stop(true));
  return { received, origin: `http://127.0.0.1:${server.port}` };
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5);
  expect(done()).toBe(true);
};
/** Long enough for a message that should not be sent to arrive. */
const quiet = () => Bun.sleep(60);

/** VM Bridge on `db`, with one VM whose shell stream the test plays. Opening it again on the same database is a restart. */
async function open(db = openDatabase(":memory:")) {
  const { store, fleet, hub, traffic, notifications, settings } = openBridge({
    db,
    key: () => ({ key: new Uint8Array(32).fill(7), location: "the test", created: false }),
    passwords: bunPasswords,
    openSocket: () => Promise.reject(new Error("No VM here has a socket.")),
    prepare: () => {},
  });
  notifications.retryDelaysMs = [5, 5];
  cleanups.push(() => hub.close());
  if (!store.vm("vm1")) {
    store.insertVm({ id: "vm1", provider: "boxd", name: "vm1", size: "2x8", state: "ready", createdAt: 0 });
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.addProjectVm("p1", "vm1");
  }
  let shell: (values: unknown[]) => void = () => {};
  const backend = {
    call: async () => ({ environment: { orchestrationProtocolVersion: 2, environmentId: "env-vm1" } }),
    request: (tag: string, _payload: unknown, handler: (frame: unknown) => void) => {
      if (tag === "orchestration.subscribeShell") shell = (values) => handler({ _tag: "Chunk", values });
      return () => {};
    },
  } as unknown as Backend;
  const connect = () => fleet.onConnect("vm1", backend);
  await connect();
  return {
    db,
    hub,
    traffic,
    notifications,
    bridgeId: settings.get("bridgeId"),
    connect,
    snapshot: (...threads: Wire[]) => shell([{ kind: "snapshot", snapshot: { projects: [], threads, archivedThreads: [] } }]),
    update: (thread: Wire) => shell([{ kind: "thread.updated", thread, location: "active", sequence: 2 }]),
  };
}

const thread = (fields: Wire = {}): Wire => ({ id: "t1", projectId: "p1", title: "Fix login", status: "idle", latestRunId: null, ...fields });
const running = (run = "r1") => thread({ status: "running", activeRunId: run, latestRunId: run });
const done = (run = "r1") => thread({ status: "completed", latestRunId: run });
const asking = (id: string, kind = "command_execution_approval") => thread({ status: "running", activeRunId: "r1", latestRunId: "r1", pendingRuntimeRequest: { id, kind } });

describe("what each kind of address gets", () => {
  /** Saves `path` on a stand-in as the address and has a thread ask for an approval. */
  async function send(kind: NotificationKind, path: string, title = "Fix login") {
    const server = standIn();
    const bridge = await open();
    bridge.notifications.save(kind, server.origin.replace("//", path.includes("@") ? `//${path.split("@")[0]}@` : "//") + path.split("@").at(-1));
    bridge.snapshot(running());
    bridge.update({ ...asking("a1"), title });
    await until(() => server.received.length > 0);
    return { ...server.received[0]!, link: `https://app.t3.codes/threads/${bridge.bridgeId}/t1` };
  }

  test("ntfy: JSON to the server's root, with the topic, a priority and the link", async () => {
    const { path, body, link } = await send("ntfy", "/my-topic", "Приве́т\n🚀");
    expect(path).toBe("/");
    expect(body).toEqual({ topic: "my-topic", title: "app needs approval", message: "Приве́т 🚀", priority: 4, click: link });
  });

  test("ntfy under a path, behind a sign-in", async () => {
    const { path, authorization, body } = await send("ntfy", "me:p%40ss@/ntfy/my-topic?auth=abc");
    expect(path).toBe("/ntfy/?auth=abc");
    expect(authorization).toBe(`Basic ${btoa("me:p@ss")}`);
    expect(body.topic).toBe("my-topic");
  });

  test("Slack: text in which a title cannot mention a channel or make its own link", async () => {
    const { path, body, link } = await send("slack", "/services/T0/B0/token", "<!channel> a & b");
    expect(path).toBe("/services/T0/B0/token");
    expect(body).toEqual({ text: `*app needs approval*\n<${link}|&lt;!channel&gt; a &amp; b>` });
  });

  test("a webhook: title, text and url", async () => {
    const { path, body, link } = await send("webhook", "/hook?key=1");
    expect(path).toBe("/hook?key=1");
    expect(body).toEqual({ title: "app needs approval", text: "Fix login", url: link });
  });
});

describe("when a message is sent", () => {
  async function setup(db?: ReturnType<typeof openDatabase>) {
    const server = standIn();
    const bridge = await open(db);
    bridge.notifications.save("webhook", `${server.origin}/hook`);
    return { ...bridge, titles: () => server.received.map(({ body }) => body.title) };
  }

  test("once per change, however often the VM reports it, reconnects or VM Bridge restarts", async () => {
    const first = await setup();
    first.snapshot(running());
    for (let i = 0; i < 3; i++) first.update({ ...asking("a1"), updatedAt: String(i) });
    first.snapshot(asking("a1"));
    await first.connect();
    first.snapshot(asking("a1"));
    await until(() => first.titles().length > 0);
    first.hub.close();

    const second = await setup(first.db);
    second.snapshot(asking("a1"));
    second.update(asking("a1"));
    await quiet();
    expect(first.titles()).toEqual(["app needs approval"]);
    expect(second.titles()).toEqual([]);

    // Another request, a question and the end are each new.
    second.update(asking("a2"));
    second.update(asking("q1", "user_input"));
    second.update(running());
    second.update(done());
    await until(() => second.titles().length === 3);
    expect(second.titles().sort()).toEqual(["app finished", "app needs approval", "app needs your input"]);
  });

  test("what changed while VM Bridge was stopped is told, and old threads are not", async () => {
    const first = await setup();
    first.snapshot(running(), { ...done(), id: "old" });
    first.hub.close();
    const second = await setup(first.db);
    second.snapshot({ ...done(), title: "New result" }, { ...done(), id: "old" });
    await until(() => second.titles().length > 0);
    await quiet();
    expect(second.titles()).toEqual(["app finished"]);
  });

  test("a VM's first report has only old news, and so has a thread first seen finished", async () => {
    const { snapshot, update, titles } = await setup();
    snapshot(done(), { ...asking("a1"), id: "t2" });
    update({ ...done(), id: "copy" });
    await quiet();
    expect(titles()).toEqual([]);
  });

  test("a state that goes away and comes back for the same run is not told again", async () => {
    const { snapshot, update, titles } = await setup();
    snapshot(running());
    update(done());
    update({ ...done(), pendingBackgroundTasks: [{ taskId: "s1", kind: "subagent" }] });
    update({ ...done(), pendingRuntimeRequest: { id: "a1", kind: "command_execution_approval" } });
    update(done());
    update(running("r2"));
    update({ ...done("r2"), status: "failed" });
    await until(() => titles().length === 3);
    await quiet();
    expect(titles().sort()).toEqual(["app failed", "app finished", "app needs approval"]);
  });

  test("not when the user stopped it or put it away, nor for the result of an agent's own agents", async () => {
    const { snapshot, update, titles } = await setup();
    const child = { lineage: { relationshipToParent: "subagent", parentThreadId: "t1" }, creationSource: "mcp" };
    const quietEnds: Wire[] = [{ latestRunStopRequested: true }, { latestRunQuiet: true }, { settledOverride: "settled" }, { archivedAt: "2026-12-24T00:00:00Z" }, { delegatedFrom: { threadId: "x" } }, child];
    for (const [index, fields] of quietEnds.entries()) {
      const id = `quiet${index}`;
      if (index === 0) snapshot(running());
      update({ ...running(), id, ...child });
      update({ ...done(), id, ...fields });
    }
    await quiet();
    expect(titles()).toEqual([]);
    // Its approval stops the work all the same.
    update({ ...running(), id: "child", ...child });
    update({ ...asking("a9"), id: "child", ...child });
    await until(() => titles().length === 1);
  });

  test("nothing without an address, nor once it is removed", async () => {
    const { notifications, snapshot, update, titles } = await setup();
    notifications.remove();
    snapshot(running());
    update(done());
    await quiet();
    expect(titles()).toEqual([]);
    expect(notifications.address()).toBeNull();
  });
});

test("a thread's alert follows T3's rules for background work", () => {
  const withTask = (task: Wire, fields: Wire = {}) => threadAlert({ ...done(), pendingBackgroundTasks: [task], ...fields })?.state ?? null;
  expect(withTask({ taskId: "1", kind: "command" })).toBe("done");
  expect(withTask({ taskId: "1", kind: "command", awaited: true })).toBeNull();
  expect(withTask({ taskId: "1", kind: "subagent" })).toBeNull();
  expect(withTask({ taskId: "1", kind: "command", needsUserAction: true })).toBe("input");
  expect(withTask({ taskId: "1", kind: "monitor" })).toBe("done");
  // Each line a monitor prints wakes the agent for a run that completes.
  expect(withTask({ taskId: "1", kind: "monitor" }, { latestRunBackgroundWake: true })).toBeNull();
  expect(withTask({ taskId: "pull-request-watch:1", kind: "monitor" }, { latestRunBackgroundWake: true })).toBe("done");
  expect(threadAlert(asking("a", "auth_refresh"))).toBeNull();
});

describe("when sending fails", () => {
  const token = "xoxb-very-secret-token";
  const failures = (traffic: Traffic): TrafficEvent[] => traffic.recent.filter((event) => event.status === "error");

  async function setup(answer: (index: number) => Response | Promise<Response>) {
    const server = standIn(answer);
    const bridge = await open();
    bridge.notifications.save("slack", `${server.origin}/services/T0/B0/${token}`);
    bridge.snapshot(running());
    return { ...bridge, received: server.received };
  }

  test("a passing failure is tried again, and leaves nothing in the log", async () => {
    const { update, received, traffic } = await setup((index) => (index < 2 ? new Response("busy", { status: 503 }) : new Response("ok")));
    update(asking("a1"));
    await until(() => received.length === 3);
    await quiet();
    expect(received.length).toBe(3);
    expect(failures(traffic)).toEqual([]);
  });

  test("a lasting one ends in the log, without the address", async () => {
    const { db, update, received, traffic } = await setup(() => new Response(`down for ${token}`, { status: 500 }));
    update(asking("a1"));
    await until(() => failures(traffic).length > 0);
    expect(received.length).toBe(3);
    expect(failures(traffic)).toMatchObject([{ kind: "system", operation: "Send notification", vmId: "vm1", reason: "Slack answered 500: down for ..." }]);
    for (const table of ["errors", "settings", "secrets"]) expect(JSON.stringify(db.all(`SELECT * FROM ${table}`))).not.toContain(token);
  });

  test("a refusal is not tried again", async () => {
    const { update, received, traffic } = await setup(() => new Response("no_service", { status: 404 }));
    update(asking("a1"));
    await until(() => failures(traffic).length > 0);
    expect(received.length).toBe(1);
    expect(failures(traffic)[0]!.reason).toBe("Slack answered 404: no_service");
  });

  test("a server that never answers does not hold up the thread", async () => {
    const { hub, update, received } = await setup(() => new Promise<Response>(() => {}));
    const started = performance.now();
    update(asking("a1"));
    expect(performance.now() - started).toBeLessThan(500);
    expect(hub.shell().threads?.[0]?.pendingRuntimeRequest).toMatchObject({ id: "a1" });
    await until(() => received.length === 1);
  });

  test("a redirect is not followed, so no other address is called", async () => {
    const inside = standIn();
    const { notifications } = await setup(() => new Response(null, { status: 307, headers: { location: `${inside.origin}/admin` } }));
    await expect(notifications.test()).rejects.toThrow("Slack answered 307, a redirect. Use the address it leads to.");
    expect(inside.received).toEqual([]);
  });

  test("a test says what the server said, or why it could not be reached", async () => {
    const answers = [Response.json({ code: 40301, http: 403, error: "forbidden" }, { status: 403 }), new Response("ok")];
    const { notifications } = await setup((index) => answers[index]!);
    await expect(notifications.test()).rejects.toThrow("Slack answered 403: forbidden");
    await notifications.test();
    notifications.save("webhook", `http://127.0.0.1:1/${token}`);
    const error = await notifications.test().catch((cause: Error) => cause.message);
    expect(error).toStartWith("The webhook could not be reached: ");
    expect(error).not.toContain(token);
  });
});

test("only a usable address is saved, and the dashboard gets just its host", async () => {
  const { notifications } = await open();
  for (const bad of ["", "my-topic", "file:///etc/passwd", "ftp://example.com/x"]) expect(() => notifications.save("webhook", bad)).toThrow("Use a full address");
  expect(() => notifications.save("ntfy", "https://ntfy.sh/")).toThrow("Add the topic");
  expect(notifications.address()).toBeNull();
  notifications.save("ntfy", "https://me:pass@ntfy.example.com/secret-topic?auth=abc");
  expect(notifications.address()).toEqual({ kind: "ntfy", host: "ntfy.example.com" });
});
