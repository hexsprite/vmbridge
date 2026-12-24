import { EventEmitter } from "node:events";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Clients } from "../src/auth/clients.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { T3Gateway } from "../src/gateway/http.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { ScheduledTasks, Wire } from "../src/gateway/types.ts";
import { databasePath, start } from "../src/index.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const unmeasured = { get: () => null, lastDisk: () => null };
const secret = "shared with the sender";
const token = "tok_1234567890-abcdefghijklmnopqrstuvwxyz012";
const hookPath = `/api/hooks/a1/${token}`;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

const webhook = (change: Wire = {}): ScheduledTasks["tasks"][number] => ({
  id: "a1",
  enabled: true,
  projectId: "p1",
  nextRunAt: null,
  schedule: { type: "webhook", signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" } },
  webhook: { path: hookPath, url: null, hasSecret: true },
  ...change,
});

/** T3's hook route: it checks the signature over the exact bytes, then answers as T3 does. */
function fakeT3() {
  const requests: { method: string; path: string; query: string; headers: Headers; body: string; signed: boolean }[] = [];
  const state = { requests, answer: async (): Promise<Response | null> => null };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const body = new Uint8Array(await request.arrayBuffer());
      const signed = request.headers.get("x-hub-signature-256") === `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
      requests.push({ method: request.method, path: pathname, query: search, headers: request.headers, body: new TextDecoder().decode(body), signed });
      return (await state.answer()) ?? (signed ? Response.json({ deliveryId: "d1" }, { status: 202 }) : Response.json({ error: "invalid_signature" }, { status: 401 }));
    },
  });
  cleanups.push(() => server.stop(true));
  return { state, requests, backend: new Backend("vm1", { url: `http://127.0.0.1:${server.port}`, headers: { "x-provider": "preview-key" } } as never, "bridge-session", (() => {}) as never) };
}

function setup({ tasks = [webhook()], state = "sleeping" as "sleeping" | "ready" } = {}) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  store.insertVm({ id: "vm1", provider: "boxd", name: "vm1", size: "2x8", state, createdAt: 0 });
  store.insertVm({ id: "vm2", provider: "boxd", name: "vm2", size: "2x8", state: "sleeping", createdAt: 1 });
  store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
  store.addProjectVm("p1", "vm1");
  store.setCheckout("p1", "vm1", "/workspace/app");
  store.saveSchedules("vm1", { tasks });
  const t3 = fakeT3();
  const events: Parameters<Traffic["record"]>[0][] = [];
  const refused: { path: string; reason: string }[] = [];
  const control = { refusal: null as string | null, wakes: 0, wakeFails: false, leases: 0 };

  /** VM Bridge on this database, as after a start. Its fleet wakes a VM by connecting the fake T3. */
  const open = (awake = state === "ready") => {
    const backends = new Map<string, Backend>(awake ? [["vm1", t3.backend]] : []);
    const fleet: Fleet = Object.assign(new EventEmitter(), {
      backend: (id: string) => backends.get(id),
      ensure: async (id: string) => {
        if (backends.has(id)) return backends.get(id);
        control.wakes++;
        if (control.wakeFails) throw new Error("The provider did not answer.");
        backends.set(id, t3.backend);
        fleet.emit("awake", id);
        return t3.backend;
      },
      lease: () => {
        control.leases++;
        return () => void control.leases--;
      },
      machineAway: () => false,
      reserved: () => null,
      refusal: () => control.refusal,
      place: async () => "vm1",
      connected: () => [...backends.keys()],
    }) as unknown as Fleet;
    const traffic = { record: (event: (typeof events)[number]) => events.push(event), refused: (event: (typeof refused)[number]) => refused.push(event) } as unknown as Traffic;
    const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
    const rpc = new Rpc(hub, { requireReady: () => {} } as never, {} as never, traffic, () => false);
    const gateway = new T3Gateway(hub, rpc, new Clients(store.db));
    cleanups.push(() => gateway.close());
    const send = async (path = hookPath, init: RequestInit = {}) =>
      (await gateway.fetch(new Request(`https://bridge.test${path}`, { method: "POST", ...(init.body === undefined ? signedBy() : {}), ...init }), () => null, () => null))!;
    return { hub, rpc, fleet, backends, send };
  };
  const waiting = () => store.db.all<{ sent_at: number | null }>("SELECT sent_at FROM webhook_requests ORDER BY seq");
  return { store, t3, events, refused, control, open, waiting, ...open() };
}

const signedBy = (body = "{}") => ({ body, headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` } });

async function until(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

describe("requests to a webhook automation", () => {
  test("wake its VM, and reach T3 with the bytes and headers its signature check needs and none of VM Bridge's", async () => {
    const { send, t3, control, waiting } = setup();
    // Spaces and escapes that parsing and writing the JSON again would lose.
    const body = '{ "action":"opened",\n  "title":"caf\\u00e9 é" }';
    const response = await send(`${hookPath}?from=ci&x=%20y`, {
      ...signedBy(body),
      headers: {
        ...signedBy(body).headers,
        "content-type": "application/json",
        "x-github-event": "pull_request",
        authorization: "Bearer the-sender",
        cookie: "vmbridge=session",
        "x-forwarded-for": "203.0.113.9",
        "cf-connecting-ip": "203.0.113.9",
        "x-t3-relay-delivery-id": "forged",
        traceparent: "forged",
        connection: "x-hop",
        "x-hop": "1",
      },
    });
    expect([response.status, await response.json()]).toEqual([202, { queued: true }]);

    await until(() => t3.requests.length === 1 && !waiting().length);
    const [got] = t3.requests;
    expect(got).toMatchObject({ method: "POST", path: hookPath, query: "?from=ci&x=%20y", body, signed: true });
    expect(Object.fromEntries(["content-type", "x-github-event", "authorization", "x-provider"].map((name) => [name, got!.headers.get(name)]))).toEqual({
      "content-type": "application/json",
      "x-github-event": "pull_request",
      authorization: "Bearer the-sender",
      "x-provider": "preview-key",
    });
    for (const name of ["cookie", "x-forwarded-for", "cf-connecting-ip", "x-t3-relay-delivery-id", "traceparent", "x-hop"]) expect(got!.headers.has(name)).toBe(false);
    expect(control).toMatchObject({ wakes: 1, leases: 0 });

    // Some senders only call the address.
    expect((await send(`${hookPath}?ping=1`, { method: "GET", body: undefined, headers: {} })).status).toBe(202);
    await until(() => t3.requests.length === 2 && !waiting().length);
    expect(t3.requests[1]).toMatchObject({ method: "GET", query: "?ping=1", body: "" });
    expect((await send(hookPath, { body: undefined, headers: {} })).status).toBe(202);
    await until(() => t3.requests.length === 3 && !waiting().length);
  });

  test("get the same answer for a wrong hook and a wrong token, before anything is read, kept or woken", async () => {
    const { send, refused, control, waiting } = setup();
    let read = false;
    const answers = [];
    for (const path of [`/api/hooks/a1/${token.slice(0, -1)}x`, `/api/hooks/other/${token}`, "/api/hooks/a1/", "/api/hooks/", "/api/hooks/a1/%", `${hookPath}/more`]) {
      const body = new ReadableStream({ pull: () => void (read = true) }, { highWaterMark: 0 });
      const response = await send(path, { body, headers: {} });
      answers.push([response.status, await response.text(), [...response.headers].filter(([name]) => name !== "date")]);
    }
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0]!.slice(0, 2)).toEqual([404, '{"error":"hook_not_found"}']);
    expect([read, waiting(), control.wakes]).toEqual([false, [], 0]);
    // The log never shows an address someone could use.
    expect(new Set(refused.map(({ path }) => path))).toEqual(new Set(["/api/hooks/:hook"]));
  });

  test("go only to the VM whose T3 gave the address, whatever another VM claims", async () => {
    const { store, open, t3, control } = setup();
    store.saveSchedules("vm2", { tasks: [webhook({ webhook: { path: "/api/hooks/a1/planted", url: null, hasSecret: false } })] });
    const { send, hub } = open(false);
    const ensured: string[] = [];
    const ensure = hub.fleet.ensure.bind(hub.fleet);
    hub.fleet.ensure = (id) => (ensured.push(id), ensure(id));
    expect((await send()).status).toBe(202);
    await until(() => t3.requests.length === 1);
    expect([ensured, control.wakes]).toEqual([["vm1"], 1]);
  });

  test("are refused as T3 would while the automation is off, for a wrong method, and past a size or rate", async () => {
    const off = setup({ tasks: [webhook({ enabled: false })] });
    expect((await off.send()).status).toBe(409);
    expect((await off.send(hookPath, { method: "DELETE", body: undefined })).status).toBe(405);

    const { send, waiting, control } = setup();
    control.refusal = "Budget reached.";
    const megabyte = "x".repeat(1024 * 1024);
    // With its length announced, and without.
    expect((await send(hookPath, { body: `${megabyte}x`, headers: { "content-length": String(megabyte.length + 1) } })).status).toBe(413);
    expect((await send(hookPath, { body: new Blob([megabyte, "x"]).stream(), headers: {} })).status).toBe(413);
    control.refusal = null;
    control.wakeFails = true;
    expect((await send(hookPath, signedBy(megabyte))).status).toBe(202);
    for (let i = 0; i < 57; i++) expect((await send()).status).toBe(202);
    const limited = await send();
    expect([limited.status, limited.headers.get("retry-after"), waiting().length]).toEqual([429, "60", 58]);
    // The failed wake is not tried again for each new request.
    expect(control.wakes).toBe(1);
  });

  test("do not pile up without limit for a VM that stays away", async () => {
    const { store, send, control, waiting } = setup();
    control.wakeFails = true;
    for (let i = 0; i < 100; i++) {
      store.db.run("INSERT INTO webhook_requests (vm_id, task_id, request, body, received_at) VALUES ('vm1', 'a1', '', x'00', ?)", Date.now());
    }
    const full = await send();
    expect([full.status, waiting().length]).toEqual([503, 100]);
  });

  test("do not wake a VM past the budget, but reach one that is awake", async () => {
    const asleep = setup();
    asleep.control.refusal = "VM Bridge reached this month's budget of $20.00.";
    const refused = await asleep.send();
    expect([refused.status, await refused.text()]).toEqual([503, '{"error":"unavailable"}']);
    expect([asleep.waiting(), asleep.control.wakes, asleep.refused[0]?.reason]).toEqual([[], 0, asleep.control.refusal]);

    const awake = setup({ state: "ready" });
    awake.control.refusal = asleep.control.refusal;
    expect((await awake.send()).status).toBe(202);
    await until(() => awake.t3.requests.length === 1);
  });

  test("never wake a VM the user does not trust, and those already waiting go out only once it is trusted again", async () => {
    const { store, control, hub, send, waiting, refused, t3 } = setup();
    control.wakeFails = true;
    expect((await send()).status).toBe(202);
    await until(() => control.wakes === 1);
    control.wakeFails = false;
    store.setDistrusted("vm1", Date.now());
    expect((await send()).status).toBe(409);
    expect(refused.at(-1)?.reason).toContain("not trusted");
    await hub.webhooks.deliverWaiting();
    expect([control.wakes, waiting(), t3.requests]).toEqual([1, [{ sent_at: null }], []]);

    store.setDistrusted("vm1", null);
    hub.emit("awake", "vm1");
    await until(() => t3.requests.length === 1);
  });
});

describe("delivery", () => {
  test("a request kept through a restart goes out once, and one cut off while being sent is not sent again", async () => {
    const { send, open, control, waiting, t3, events } = setup();
    control.wakeFails = true;
    await send(hookPath, signedBy('{"n":1}'));
    await until(() => control.leases === 0 && control.wakes === 1);
    expect(waiting()).toEqual([{ sent_at: null }]);

    // The next start wakes the VM. It stops again before T3's answer arrives.
    control.wakeFails = false;
    let answer = (_: null) => {};
    t3.state.answer = () => new Promise((resolve) => (answer = resolve));
    void open(false).hub.webhooks.deliverWaiting();
    await until(() => t3.requests.length === 1);
    expect(waiting()).toEqual([{ sent_at: expect.any(Number) }]);

    t3.state.answer = async () => null;
    const restarted = open(false);
    await restarted.hub.webhooks.deliverWaiting();
    expect([t3.requests.map(({ body }) => body), waiting()]).toEqual([['{"n":1}'], []]);
    expect(events.at(-1)).toMatchObject({ status: "error", operation: "Webhook request dropped" });
    answer(null);
  });

  test("goes out in order, again later when T3 is too busy, and not again when the VM gave no answer", async () => {
    const { send, t3, hub, waiting, events } = setup({ state: "ready" });
    t3.state.answer = async () => Response.json({ error: "queue_full" }, { status: 429 });
    await send(hookPath, signedBy('{"n":1}'));
    await until(() => t3.requests.length === 1 && waiting()[0]?.sent_at === null);
    await send(hookPath, signedBy('{"n":2}'));
    await hub.webhooks.deliverWaiting();
    expect([t3.requests.length, waiting().length]).toEqual([1, 2]);

    t3.state.answer = async () => null;
    const now = Date.now;
    Date.now = () => now() + 31_000;
    cleanups.push(() => (Date.now = now));
    await hub.webhooks.deliverWaiting();
    expect([t3.requests.map(({ body }) => body), waiting()]).toEqual([['{"n":1}', '{"n":1}', '{"n":2}'], []]);

    t3.backend.http = async () => Promise.reject(new Error("The T3 server on VM vm1 did not answer."));
    await send();
    await until(() => !waiting().length);
    expect(events.at(-1)).toMatchObject({ status: "error", operation: "Webhook request dropped", vmId: "vm1" });
  });

  test("drops what waited longer than its automation allows, or whose automation is gone, without waking the VM", async () => {
    const { store, send, open, control, waiting, t3 } = setup({ tasks: [webhook({ schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: 10 } })] });
    control.wakeFails = true;
    await send();
    await until(() => control.leases === 0 && control.wakes === 1);
    store.db.run("UPDATE webhook_requests SET received_at = received_at - ?", 11 * 60_000);
    await open(false).hub.webhooks.deliverWaiting();
    expect([waiting(), control.wakes]).toEqual([[], 1]);

    await open(false).send();
    await until(() => control.leases === 0 && control.wakes === 2);
    store.saveSchedules("vm1", { tasks: [] });
    await open(false).hub.webhooks.deliverWaiting();
    expect([waiting(), control.wakes, t3.requests]).toEqual([[], 2, []]);
  });

  test("holds the VM awake while T3 waits for more requests to join one", async () => {
    const schedule = { type: "webhook", signature: null, dedupe: { coalesceKey: "{{body.id}}", coalesceWindowSeconds: 600 } };
    const { send, t3, control, waiting } = setup({ tasks: [webhook({ schedule })] });
    await send();
    await until(() => t3.requests.length === 1 && !waiting().length);
    expect(control.leases).toBe(1);
  });
});

describe("webhook automations from T3 clients", () => {
  function client() {
    const sent: Wire[] = [];
    return { sent, client: { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame), open: () => true } satisfies RpcClient };
  }

  test("are saved on their project's VM, and their token rotates and request log opens there", async () => {
    const { rpc, t3 } = setup();
    const asked: [string, Wire][] = [];
    t3.backend.request = (tag, payload, handler) => {
      asked.push([tag, payload as Wire]);
      handler({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { task: webhook() } } });
      return () => {};
    };
    const { client: device, sent } = client();
    const signature = { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=", secret };
    const calls: [string, Wire][] = [
      ["scheduledTasks.upsert", { title: "Review", projectId: "p1", schedule: { type: "webhook", signature } }],
      ["scheduledTasks.rotateWebhookToken", { id: "a1" }],
      ["scheduledTasks.listWebhookDeliveries", { id: "a1", acceptAnyOutcome: true }],
      ["scheduledTasks.getWebhookDelivery", { id: "a1", deliveryId: "d1" }],
    ];
    for (const [tag, payload] of calls) await rpc.handle(device, { _tag: "Request", id: tag, tag, payload });
    expect(asked).toEqual(calls);
    // The address reaches the client as T3 gave it.
    expect(sent.map((frame) => ((frame.exit as Wire).value as { task: Wire }).task.webhook)).toEqual(calls.map(() => webhook().webhook));
  });

  test("keep their address sealed in the database, and a list saved before that still reads", () => {
    const { store } = setup();
    expect(JSON.stringify(store.db.all("SELECT scheduled_tasks FROM vm_snapshots"))).not.toContain(token);
    expect(store.schedules().get("vm1")).toEqual({ tasks: [webhook()] });
    store.saveSnapshot("vm1", "scheduled_tasks", { tasks: [webhook()] });
    expect(store.schedules().get("vm1")).toEqual({ tasks: [webhook()] });
  });
});

test("a running VM Bridge takes a webhook without an announced length, and still refuses such a body elsewhere", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-webhooks-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(databasePath(dir));
  db.run("INSERT INTO vms (id, provider, name, size, state, created_at, sandbox_id) VALUES ('vm1', 'boxd', 'one', '2x8', 'sleeping', 0, 'sb1')");
  db.run("INSERT INTO vm_snapshots (vm_id, scheduled_tasks) VALUES ('vm1', ?)", JSON.stringify({ tasks: [webhook()] }));
  // The webhook wakes the VM, which would ask npm for the newest T3.
  db.run(`INSERT INTO settings (key, value) VALUES ('t3Version', '"1.0.0"')`);
  db.close();
  const bridge = await start({ dir, host: "127.0.0.1", port: 0 });
  cleanups.push(() => bridge.stop());
  // In two parts with a pause, so Bun cannot count it and add the length itself.
  const post = (path: string, size: number) => {
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(new Uint8Array(size - 1));
        await Bun.sleep(20);
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    });
    return fetch(`http://127.0.0.1:${bridge.port}${path}`, { method: "POST", body }).then((response) => response.status);
  };

  expect(await post(hookPath, 1000)).toBe(202);
  expect(await post(hookPath, 1024 * 1024 + 1)).toBe(413);
  expect(await post(`${hookPath}x`, 1000)).toBe(404);
  expect(await post("/api/projects/mutate", 1000)).toBe(413);
}, 20_000);
