import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import type { Overview } from "@vmbridge/contracts";
import { Admin, type AdminDeps } from "../src/admin.ts";

class EventsOnly extends Admin {
  override overview() {
    return {} as Overview;
  }
}

function setup() {
  const deps = {
    network: { allows: async () => true },
    auth: { authenticated: () => true, watch: () => () => {} },
    traffic: { subscribe: () => () => {} },
    fleet: new EventEmitter(),
    hub: new EventEmitter(),
    store: {},
  };
  const admin = new EventsOnly(deps as unknown as AdminDeps);
  const open = (query: string, address: string, host = "127.0.0.1:3774", signal?: AbortSignal) =>
    admin.fetch(new Request(`http://${host}/admin/api/events${query}`, { signal }), { address, secure: false });
  return { admin, open };
}

test("the menu bar app on this machine stands in for VM Bridge's own notifications while its stream is open", async () => {
  const { admin, open } = setup();
  const first = await open("?notifies=1", "127.0.0.1");
  const second = await open("?notifies=1", "::1");
  expect(admin.notified).toBe(true);
  await first.body!.cancel();
  expect(admin.notified).toBe(true);
  await second.body!.cancel();
  expect(admin.notified).toBe(false);
});

test("a dashboard, or the app on another machine, does not", async () => {
  const { admin, open } = setup();
  const streams = [await open("", "127.0.0.1"), await open("?notifies=1", "100.64.0.7"), await open("?notifies=1", "tailscale:someone@example.com")];
  expect(admin.notified).toBe(false);
  for (const stream of streams) await stream.body!.cancel();
});

test("an app behind a proxy on this machine is on another one", async () => {
  const { admin, open } = setup();
  const stream = await open("?notifies=1", "127.0.0.1", "vmbridge.example.com");
  expect(admin.notified).toBe(false);
  await stream.body!.cancel();
});

test("a stream that is both aborted and cancelled ends once", async () => {
  const { admin, open } = setup();
  const abort = new AbortController();
  const gone = await open("?notifies=1", "127.0.0.1", undefined, abort.signal);
  const stays = await open("?notifies=1", "127.0.0.1");
  abort.abort();
  await gone.body!.cancel();
  expect(admin.notified).toBe(true);
  await stays.body!.cancel();
  expect(admin.notified).toBe(false);
});
