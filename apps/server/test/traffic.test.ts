import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import type { TrafficEvent } from "@vmbridge/contracts";
import { Clients } from "../src/auth/clients.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { T3Gateway } from "../src/gateway/http.ts";
import type { Hub } from "../src/gateway/hub.ts";
import type { Rpc } from "../src/gateway/rpc.ts";
import { Store } from "../src/store.ts";
import { keptErrors, problemMs, refusedWindowMs, sessionEveryMs, Traffic } from "../src/traffic.ts";
import { testEncryption } from "./key.ts";

let quiet: ReturnType<typeof spyOn>;
beforeEach(() => (quiet = spyOn(console, "error").mockImplementation(() => {})));
afterEach(() => quiet.mockRestore());

describe("background failures", () => {
  test("survive a restart and flag their VM or provider until the same operation works again", () => {
    const db = openDatabase(":memory:");
    const traffic = new Traffic(db);
    traffic.record({ kind: "provider", operation: "sleep VM", vmId: "vm1", provider: "boxd", status: "error", reason: "boxd is down.\nstack trace" });
    traffic.record({ kind: "provider", operation: "delete untracked VM", provider: "railway", status: "error", reason: "Timed out." });
    traffic.record({ kind: "rpc", operation: "orchestration.dispatchCommand", status: "error" });
    expect(quiet).toHaveBeenCalledWith("[error] sleep VM: boxd is down. (VM vm1)");

    const restarted = new Traffic(db);
    expect(restarted.recent.map((event) => event.operation)).toEqual(["sleep VM", "delete untracked VM"]);
    expect(restarted.problems()).toEqual({
      vms: new Map([["vm1", "Sleep VM failed: boxd is down."]]),
      providers: new Map([["railway", "Delete untracked VM failed: Timed out."]]),
    });

    restarted.record({ kind: "provider", operation: "sleep VM", vmId: "vm1", status: "ok" });
    restarted.record({ kind: "provider", operation: "delete untracked VM", provider: "railway", status: "ok" });
    expect(restarted.problems()).toEqual({ vms: new Map(), providers: new Map() });
    // Still in the log.
    expect(new Traffic(db).recent).toHaveLength(2);
  });

  test("a failed base snapshot build does not flag its provider, since Setup shows it", () => {
    const traffic = new Traffic(openDatabase(":memory:"));
    traffic.record({ kind: "provider", operation: "look for untracked VMs", provider: "boat", status: "error", reason: "HTTP 401" });
    traffic.record({ kind: "provider", operation: "build medium base snapshot", provider: "boat", status: "error", reason: "HTTP 401" });
    traffic.record({ kind: "provider", operation: "build 2x4 snapshot for acme/app", provider: "boat", status: "error", reason: "exit 1" });
    expect(traffic.problems().providers).toEqual(new Map([["boat", "Look for untracked VMs failed: HTTP 401"]]));
  });

  test("keep their VM's name once it is deleted, also after a restart", () => {
    const db = openDatabase(":memory:");
    const store = new Store(db, testEncryption);
    const traffic = new Traffic(db);
    store.insertVm({ id: "vm1", provider: "boxd", name: "build box", size: "2x8", state: "ready", createdAt: 0 });
    traffic.record({ kind: "provider", operation: "wake VM", vmId: "vm1", status: "error" });
    // Requests come too often to look a name up for each.
    traffic.record({ kind: "rpc", operation: "vcs.refreshStatus", vmId: "vm1", status: "ok" });
    store.deleteVm("vm1");
    expect(traffic.recent.map((event) => event.vmName)).toEqual(["build box", undefined]);
    expect(new Traffic(db).recent.map((event) => event.vmName)).toEqual(["build box"]);
  });

  test("stop flagging after a day, and only the latest ones are kept", () => {
    const db = openDatabase(":memory:");
    const traffic = new Traffic(db);
    for (let i = 0; i < keptErrors + 5; i++) traffic.record({ kind: "provider", operation: `wake VM ${i}`, vmId: "vm1", status: "error" });
    expect(new Traffic(db).recent).toHaveLength(keptErrors);
    expect(traffic.problems().vms.get("vm1")).toBe(`Wake VM ${keptErrors + 4} failed`);
    expect(traffic.problems(Date.now() + problemMs + 1).vms.size).toBe(0);
  });
});

describe("request noise", () => {
  afterEach(() => jest.useRealTimers());

  test("requests without a device session are logged as one entry per window and reason, with no unknown path", async () => {
    jest.useFakeTimers();
    const traffic = new Traffic(openDatabase(":memory:"));
    const pushed: TrafficEvent[] = [];
    traffic.subscribe((event) => pushed.push(event));
    const gateway = new T3Gateway({ traffic } as unknown as Hub, {} as Rpc, new Clients(openDatabase(":memory:")));
    const upgrade = () => null;
    try {
      for (let i = 0; i < 600; i++) await gateway.fetch(new Request(`http://bridge/api/${"x".repeat(8000)}${i}`), upgrade, upgrade);
      await gateway.fetch(new Request("http://bridge/api/projects", { headers: { authorization: "Bearer wrong" } }), upgrade, upgrade);
      expect(pushed).toEqual([]);
      jest.advanceTimersByTime(refusedWindowMs);
      expect(pushed.map((event) => [event.operation, event.reason])).toEqual([
        ["Refused 600 requests to an unknown path", "no token"],
        ["Refused 1 request to /api/projects", "unknown token"],
      ]);
      expect(traffic.recent).toHaveLength(2);
    } finally {
      gateway.close();
    }
  });

  test("request floods do not push startup, pairing or failures out of the log", () => {
    const traffic = new Traffic();
    traffic.record({ kind: "system", operation: "VM Bridge started" });
    traffic.record({ kind: "system", operation: "Device paired" });
    for (let i = 0; i < 2000; i++) traffic.record({ kind: "rpc", operation: `call ${i}`, status: "ok" });
    const operations = traffic.recent.map((event) => event.operation);
    expect(operations.slice(0, 3)).toEqual(["VM Bridge started", "Device paired", "call 1500"]);
    expect(operations).toHaveLength(502);
  });

  test("busy sessions do not push a device's failed request, which its warning comes from, out of the log", () => {
    const traffic = new Traffic();
    traffic.record({ kind: "http", operation: "GET /api/projects", clientId: "desk", status: "error" });
    for (let i = 0; i < 2000; i++) traffic.session({ operation: "Codex session", clientId: "mac", vmId: "vm1" })();
    expect(traffic.recent[0]).toMatchObject({ clientId: "desk", status: "error" });
  });

  test("a session in use is one entry each window, however much passes", () => {
    const now = spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const traffic = new Traffic();
      const passed = traffic.session({ operation: "Codex session", vmId: "vm1" });
      expect(traffic.recent).toEqual([]);
      for (let i = 0; i < 100; i++) passed();
      expect(traffic.recent).toHaveLength(1);
      now.mockReturnValue(1_000_000 + sessionEveryMs);
      for (let i = 0; i < 100; i++) passed();
      expect(traffic.recent).toHaveLength(2);
    } finally {
      now.mockRestore();
    }
  });

  test("long operation text is cut short", () => {
    const traffic = new Traffic();
    traffic.record({ kind: "http", operation: `GET /api/${"x".repeat(8000)}`, status: "error" });
    expect(traffic.recent[0]!.operation.length).toBeLessThanOrEqual(200);
  });
});
