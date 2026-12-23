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
  };
  const admin = new EventsOnly(deps as unknown as AdminDeps);
  const open = (query: string, address: string) => admin.fetch(new Request(`http://127.0.0.1:3774/admin/api/events${query}`), { address, secure: false });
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
