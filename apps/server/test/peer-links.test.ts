import { EventEmitter } from "node:events";
import { afterEach, expect, test } from "bun:test";
import { Clients } from "../src/auth/clients.ts";
import { PrivatePeers } from "../src/bun/peer-routes.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { T3Gateway, tokenExchange } from "../src/gateway/http.ts";
import { Hub } from "../src/gateway/hub.ts";
import type { PeerRoutes } from "../src/gateway/peer-links.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend, Frame } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const target = "abcdef012345";
const ticket = "only-the-tunnel-may-redeem";
const access = "approval-required";
const card = (url: string, pairingCode: string) => ({
  threadId: "thread", turnItemId: "item", answer: { type: "link", urls: [url], access, pairingCode },
});

function setup() {
  const db = openDatabase(":memory:");
  const store = new Store(db, testEncryption);
  const settings = new Settings(db);
  const events: { vm: string; tag: string; payload: Wire }[] = [];
  const names = new Map<string, Wire[]>();
  let creates = 0;
  let pending = true;
  let closed = 0;
  let interrupted = 0;
  let port = 0;
  let wait = Promise.resolve();
  const backends = new Map<string, Backend>();
  for (const id of ["home", "source", target]) {
    store.insertVm({ id, name: id, provider: id === target ? "daytona" : "aws", size: id === target ? "2x4" : "instance", state: "ready", createdAt: backends.size });
    store.updateVm(id, { sandboxId: id });
    store.saveSnapshot(id, "config", { environment: { environmentId: id, capabilities: { peerLinks: true } } });
    backends.set(id, {
      request(tag: string, payload: Wire, send: (frame: Frame) => void) {
        events.push({ vm: id, tag, payload });
        if (tag.endsWith(".subscribeThread")) send({ _tag: "Chunk", requestId: "other", values: [{ vm: id }] });
        else send({ _tag: "Exit", exit: { _tag: "Success", value: null } });
        return () => interrupted++;
      },
      async call(tag: string) {
        if (tag === "orchestration.getTurnItem") return { item: { id: "item", type: "link_request", linkStatus: pending ? "pending" : "linked", runId: "r", nodeId: "n" } };
        return { links: names.get(id) ?? [] };
      },
      async json(path: string) {
        expect(id).toBe(target);
        expect(path).toBe("/api/auth/pairing-token");
        return { purpose: "peer-link", access, credential: "one-time-code" };
      },
    } as unknown as Backend);
  }
  store.saveSnapshot("source", "shell", { threads: [{ id: "thread", activeRunId: "r" }] });
  store.setThreadVm("thread", "source");
  store.setThreadVm("remote-thread", "home");
  const fleet = Object.assign(new EventEmitter(), {
    connected: () => [...backends.keys()],
    backend: (id: string) => backends.get(id),
    ensure: async (id: string) => { await wait; return backends.get(id); },
    lease: () => () => {},
    leased: () => false,
    create: async ({ provider }: { provider?: string }) => {
      if (provider) expect(provider).toBe("daytona");
      creates++;
      store.updateVm(target, { state: "ready" });
      return { id: target };
    },
    createAny: async () => (await fleet.create({})).id,
    driver: () => ({ reverse: async (_id: string, _remote: number, local: number) => { port = local; return () => closed++; } }),
  }) as unknown as Fleet;
  const traffic = { record() {} } as unknown as Traffic;
  const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null });
  const prepared: string[][] = [];
  const routes: PeerRoutes = {
    supported: () => true,
    local: async () => ({ environmentId: "mac", label: "Mac" }),
    prepare: async (...args) => { prepared.push(args); return { url: "http://127.0.0.1:45678", ticket }; },
    remove() {},
    relays: () => false,
    settled: async () => false,
  };
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false, undefined, undefined, routes);
  const clients = new Clients(db);
  const token = clients.exchange(clients.createLink("desktop").token)!;
  const id = clients.authenticate(token)!.id;
  const gateway = new T3Gateway(hub, rpc, clients);
  const sent: Wire[] = [];
  const client: RpcClient = { clientId: id, cancels: new Map(), send: (frame) => sent.push(frame), open: () => true };
  const call = (tag: string, payload: Wire = {}) => rpc.handle(client, { _tag: "Request", id: 42, tag: "peerLinks." + tag, payload });
  cleanups.push(() => { gateway.close(); hub.close(); db.close(); });
  return { call, client, events, names, prepared, sent, settings, clients, token, gateway, hub,
    counts: () => ({ creates, interrupted, closed, port }), answered: () => { pending = false; }, delay: (value: Promise<void>) => { wait = value; } };
}

test("paired devices manage links by default and can opt out independently even with the same name", async () => {
  const t = setup();
  const scopes = async (token: string) => {
    const req = new Request("http://bridge/api/auth/session", { headers: { authorization: "Bearer " + token } });
    const result = await t.gateway.fetch(req, () => null, () => null);
    return (await result!.json() as Wire).scopes;
  };
  expect(await scopes(t.token)).toContain("access:write");
  const other = t.clients.exchange(t.clients.createLink("desktop").token)!;
  expect(await scopes(other)).toContain("access:write");
  expect((t.hub.descriptor().capabilities as Wire).peerLinks).toBe(true);
  expect(t.clients.setManageLinks(t.client.clientId, false)).toBe(true);
  expect(await scopes(t.token)).not.toContain("access:write");
  expect(await scopes(other)).toContain("access:write");
  for (const tag of ["link", "unlink", "answerRequest", "pairLink", "pairClient"]) await t.call(tag, {});
  expect(t.events).toHaveLength(0);
  expect(t.sent).toHaveLength(5);
  expect(JSON.stringify(t.sent)).toContain("EnvironmentAuthorizationError");
});

test("the pairing choice is reflected in both token exchange and session permissions", async () => {
  const t = setup();
  for (const enabled of [undefined, false, true]) {
    const { token } = t.clients.createLink("tablet", enabled);
    const request = new Request("http://bridge/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: tokenExchange.grant, subject_token_type: tokenExchange.subject,
        requested_token_type: tokenExchange.requested, subject_token: token,
      }),
    });
    const exchange = await t.gateway.fetch(request, () => null, () => null);
    const result = await exchange!.json() as { scope: string; access_token: string };
    expect(result.scope.split(" ").includes("access:write")).toBe(enabled ?? true);
    const session = new Request("http://bridge/api/auth/session", { headers: { authorization: "Bearer " + result.access_token } });
    const response = await t.gateway.fetch(session, () => null, () => null);
    const { permissions } = await response!.json() as { permissions: string[] };
    expect(permissions).toEqual(result.scope.split(" "));
    expect(permissions.includes("access:read")).toBe(enabled ?? true);
    const id = t.clients.authenticate(result.access_token)!.id;
    expect(t.hub.managesLinks(id)).toBe(enabled ?? true);
    t.clients.revoke(id);
    expect(t.hub.managesLinks(id)).toBe(false);
    expect(t.clients.setManageLinks(id, true)).toBe(false);
  }
});

test("external cards stay on their source VM, preserving addresses and the intended identity", async () => {
  const t = setup();
  const input = card("https://remote.example", "code");
  await t.call("answerRequest", input);
  await t.call("answerRequest", { ...input, answer: { type: "decline" } });
  expect(t.events.map((event) => event.vm)).toEqual(["source", "source"]);
  expect(t.events[0]?.payload).toEqual(input);
  expect(t.prepared).toHaveLength(0);
});

test("Mac selection and manually entered local address redeem only a private route ticket", async () => {
  const t = setup();
  const input = card("https://machine.example", "private");
  await t.call("answerRequest", { ...input, answer: { ...input.answer, environmentId: "mac" } });
  await t.call("answerRequest", card("https://local.vmbridge.invalid", "private"));
  expect(t.prepared).toEqual(Array(2).fill(["source", "local", "mac", "private", access]));
  expect(t.events[0]?.payload.answer).toEqual({ type: "link", urls: ["http://127.0.0.1:45678"], access, pairingCode: ticket });
  expect(JSON.stringify(t.events)).not.toContain("private");
});

test("existing VM pairing obtains a code at the selected access without creating a VM", async () => {
  const t = setup();
  await t.call("answerRequest", card("https://" + target + ".vmbridge.invalid", "LINK"));
  expect(t.prepared).toEqual([["source", target, target, "one-time-code", access]]);
  expect(t.counts().creates).toBe(0);
});

test("provisioning requires explicit consent on a live card, retries never create twice", async () => {
  const t = setup();
  const address = "https://new.vmbridge.invalid";
  await t.call("link", { url: address, access, pairingCode: "CREATE" });
  await t.call("answerRequest", card(address, "LINK"));
  expect(t.counts().creates).toBe(0);
  await Promise.all([t.call("answerRequest", card(address, "CREATE")), t.call("answerRequest", card(address, "CREATE"))]);
  expect(t.counts().creates).toBe(1);
  expect(t.prepared[0]?.[1]).toBe(target);
  t.answered();
  t.settings.set("provisionedLinks", {});
  await t.call("answerRequest", card(address, "CREATE"));
  expect(t.counts().creates).toBe(1);
});

test("reads follow the source of the link even when the remote thread ID also exists here", async () => {
  const t = setup();
  t.names.set("source", [{ environmentId: "mac", label: "Desktop" }]);
  await t.call("names");
  await t.call("subscribeThread", { threadId: "remote-thread", environmentId: "mac" });
  expect(t.sent.at(-1)).toEqual({ _tag: "Chunk", requestId: 42, values: [{ vm: "source" }] });
  t.client.cancels.get("42")!();
  expect(t.counts().interrupted).toBe(1);
  t.names.set("home", [{ environmentId: "mac", label: "Also desktop" }]);
  await t.call("list");
  await t.call("unlink", { environmentId: "mac" });
  expect(t.events).toHaveLength(1);
});

test("interrupt during a wake sends neither a pairing request nor a provisioning request", async () => {
  const t = setup();
  const wake = Promise.withResolvers<void>();
  t.delay(wake.promise);
  const task = t.call("answerRequest", card("https://new.vmbridge.invalid", "CREATE"));
  await Bun.sleep(0);
  t.client.cancels.get("42")!();
  wake.resolve();
  await task;
  expect(t.events).toHaveLength(0);
  expect(t.counts().creates).toBe(0);
  expect(t.sent).toHaveLength(0);
});

test("private relay pins the target, preserves MCP limits, denies admin routes and consumes each ticket once", async () => {
  const t = setup();
  let environmentId = "mac";
  const received: Wire[] = [];
  const mac = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname === "/.well-known/t3/environment") return Response.json({ environmentId });
    received.push({ authorization: request.headers.get("authorization"), limit: request.headers.get("t3-mode-limit"), body: await request.json() });
    return Response.json({});
  } });
  const routes = new PrivatePeers(t.hub, async () => mac.port!);
  cleanups.push(() => { routes.remove("source", "mac"); void mac.stop(true); });
  const grant = await routes.prepare("source", "local", "mac", "code", access);
  const send = (path: string, data: Wire) => fetch("http://127.0.0.1:" + t.counts().port + path, {
    method: "POST", headers: { host: new URL(grant.url).host, "content-type": "application/json", "t3-mode-limit": "approval-required/default", authorization: "Bearer peer" },
    body: JSON.stringify(data),
  });
  expect((await send("/api/auth/pairing-token", {})).status).toBe(403);
  const decision = { authorization: {}, decision: { _tag: "pairing-code", code: grant.ticket, access } };
  expect((await send("/oauth/mcp/decision", decision)).status).toBe(200);
  expect((await send("/oauth/mcp/decision", decision)).status).toBe(403);
  expect((await send("/mcp", { id: 1 })).status).toBe(200);
  expect(received[1]).toEqual({ authorization: "Bearer peer", limit: "approval-required/default", body: { id: 1 } });
  environmentId = "wrong";
  expect((await send("/mcp", {})).status).toBe(403);
  routes.remove("source", "mac");
  expect(t.counts().closed).toBe(1);
  expect(t.settings.get("peerRoutes")).toEqual([]);
});

test("discovery and unknown credentials cannot wake a sleeping destination", async () => {
  const t = setup();
  const routes = new PrivatePeers(t.hub, async () => undefined);
  cleanups.push(() => routes.remove("source", target));
  const { url } = await routes.prepare("source", target, target, "code", access);
  let wakes = 0;
  t.hub.fleet.backend = () => undefined;
  t.hub.fleet.ensure = async () => { wakes++; throw new Error(); };
  const address = "http://127.0.0.1:" + t.counts().port;
  const headers = { host: new URL(url).host, authorization: "Bearer wrong" };
  expect((await fetch(address + "/.well-known/t3/environment", { headers })).status).toBe(200);
  expect((await fetch(address + "/mcp", { method: "POST", headers })).status).toBe(403);
  expect((await fetch(address + "/oauth/mcp/register", { method: "POST", headers })).status).toBe(403);
  expect(wakes).toBe(0);
});

test("shared destinations have separate stable controls and keep native thread links readable", async () => {
  const t = setup();
  for (const vm of ["home", "source"]) t.names.set(vm, [{ environmentId: "mac", label: "Mac" }]);
  const list = async () => {
    await t.call("list");
    return (t.sent.at(-1)!.exit as { value: { links: { environmentId: string; label: string }[] } }).value.links;
  };
  const links = await list();
  expect(links.map((link) => link.label)).toEqual(["Mac via home", "Mac via source"]);
  expect(await list()).toEqual(links);
  const [home, source] = links;
  expect(home!.environmentId).not.toBe(source!.environmentId);
  await t.call("threadItem", { environmentId: "mac", threadId: "remote-thread" });
  expect(t.events.at(-1)?.vm).toBe("home");
  await t.call("threadItem", { environmentId: source!.environmentId, threadId: "remote-thread" });
  expect(t.events.at(-1)).toEqual({ vm: "source", tag: "peerLinks.threadItem", payload: { environmentId: "mac", threadId: "remote-thread" } });
  const reuse = (environmentId: string) => t.call("answerRequest", { threadId: "thread", turnItemId: "item", answer: { type: "use-existing", environmentId } });
  await reuse(home!.environmentId);
  expect(t.events).toHaveLength(2);
  await reuse(source!.environmentId);
  expect(t.events.at(-1)?.payload.answer).toEqual({ type: "use-existing", environmentId: "mac" });
  t.names.delete("home");
  await t.call("unlink", { environmentId: home!.environmentId });
  expect(t.events.at(-1)).toEqual({ vm: "home", tag: "peerLinks.unlink", payload: { environmentId: "mac" } });
  expect(await list()).toEqual([source!]);
  await t.call("unlink", { environmentId: home!.environmentId });
  await t.call("unlink", { environmentId: "mac" });
  expect(t.events).toHaveLength(4);
  await t.call("pairLink", { environmentId: source!.environmentId, access });
  expect(t.events.at(-1)).toEqual({ vm: "source", tag: "peerLinks.pairLink", payload: { environmentId: "mac", access } });
});

test("read-only devices can resolve names without seeing addresses or access levels", async () => {
  const t = setup();
  t.names.set("home", [{ environmentId: "mac", label: "Mac", urls: ["https://private.example"], access }]);
  t.clients.setManageLinks(t.client.clientId, false);
  await t.call("list");
  expect(JSON.stringify(t.sent.at(-1))).toContain("EnvironmentAuthorizationError");
  await t.call("names");
  expect(t.sent.at(-1)?.exit).toEqual({ _tag: "Success", value: { links: [{ environmentId: "mac", label: "Mac" }] } });
});

test("the VM of a repository kept separate links only with that repository's others", async () => {
  const t = setup();
  const { store } = t.hub;
  const keep = (vmId: string, own: object | null) => store.db.run("UPDATE vms SET own = ? WHERE id = ?", own && JSON.stringify(own), vmId);
  const separate = { github: false, agent: null };
  const link = (name: string, code: string) => t.call("answerRequest", card("https://" + name + ".vmbridge.invalid", code));
  keep("source", { repo: "acme/app", separate });
  await link(target, "LINK");
  await link("local", "LINK");
  await link("new", "CREATE");
  await link("daytona", "CREATE");
  expect(t.prepared).toHaveLength(0);
  expect(t.counts().creates).toBe(0);
  keep(target, { repo: "acme/web", separate });
  await link(target, "LINK");
  // Nor may another VM reach into one.
  keep("source", null);
  await link(target, "LINK");
  await link("daytona", "LINK");
  expect(t.prepared).toHaveLength(0);
  keep("source", { repo: "acme/web", separate });
  await link(target, "LINK");
  expect(t.prepared[0]?.[1]).toBe(target);
});

test("prepare Daytona before linking, then keep the same machine for this run", async () => {
  const t = setup();
  const prepare = (create = false) => t.gateway.fetch(new Request("http://bridge/api/vmbridge/links/prepare", {
    method: "POST", headers: { authorization: "Bearer " + t.token }, body: JSON.stringify({ threadId: "thread", provider: "daytona", create }),
  }), () => null, () => null);
  t.hub.store.updateVm(target, { state: "gone" });
  expect((await prepare())?.status).toBe(409);
  expect(t.counts().creates).toBe(0);
  expect(await (await prepare(true))?.json()).toEqual({
    vmId: target, environmentId: target, provider: "daytona", linked: false, url: "https://run.vmbridge.invalid",
  });
  expect(t.prepared).toHaveLength(0);
  await t.call("answerRequest", card("https://run.vmbridge.invalid", "LINK"));
  expect(t.prepared[0]?.[1]).toBe(target);
  t.names.set("source", [{ environmentId: target, label: "Test machine", status: "reachable" }]);
  expect(await (await prepare(true))?.json()).toEqual({ vmId: target, environmentId: target, provider: "daytona", linked: true });
  t.hub.store.updateVm(target, { state: "gone" });
  expect((await prepare(true))?.status).toBe(409);
  expect(t.counts().creates).toBe(1);
  t.clients.setManageLinks(t.client.clientId, false);
  expect((await prepare(true))?.status).toBe(403);
});

test("provider selection never silently creates, changes providers or accepts a stale card", async () => {
  const t = setup();
  const choose = (provider: string, code: string) => t.call("answerRequest", card("https://" + provider + ".vmbridge.invalid", code));
  await choose("run", "LINK");
  await choose("daytonaa", "CREATE");
  await choose("daytona", "unexpected");
  expect(t.prepared).toHaveLength(0);
  await choose("daytona", "LINK");
  expect(t.prepared[0]?.[1]).toBe(target);
  await choose("aws", "CREATE");
  t.answered();
  await choose("daytona", "CREATE");
  expect(t.prepared).toHaveLength(1);
  expect(t.counts().creates).toBe(0);
});

test("the bridge picker lists all live machines without credentials and never substitutes a missing selection", async () => {
  const t = setup();
  t.settings.set("providers", ["daytona", "aws"]);
  const request = (vmId?: string) => t.gateway.fetch(new Request("http://bridge/api/vmbridge/links/prepare", {
    method: vmId ? "POST" : "GET",
    headers: { authorization: "Bearer " + t.token },
    body: vmId ? JSON.stringify({ threadId: "thread", provider: "daytona", vmId, create: true }) : undefined,
  }), () => null, () => null);
  const inventory = await (await request())!.json() as { machines: Wire[]; providers: string[] };
  expect(inventory.providers).toEqual(["daytona", "aws"]);
  expect(inventory.machines).toHaveLength(3);
  expect(inventory.machines.find((vm) => vm.id === target)).toEqual({ id: target, name: target, provider: "daytona", state: "ready" });
  expect((await request("missing"))?.status).toBe(409);
  expect((await request("source"))?.status).toBe(409);
  expect((await request(target))?.status).toBe(200);
  expect(t.counts().creates).toBe(0);
  t.clients.setManageLinks(t.client.clientId, false);
  expect((await request())?.status).toBe(403);
});

test("shutdown closes the private listener without losing the route for the next start", async () => {
  const t = setup();
  const routes = new PrivatePeers(t.hub, async () => undefined);
  await routes.prepare("source", target, target, "code", access);
  t.hub.close();
  expect(t.counts().closed).toBe(1);
  expect(t.settings.get("peerRoutes")).toHaveLength(1);
});
