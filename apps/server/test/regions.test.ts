import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/bun/sqlite.ts";
import { dashboardKey, start } from "../src/index.ts";
import { providers, sizeOf } from "../src/providers/index.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { testEncryption } from "./key.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Sent {
  path: string;
  method?: string;
  body: Record<string, unknown>;
}

/** Answers every request with `answer` and returns what was sent, so nothing reaches a provider. */
function fakeFetch(answer: (sent: Sent) => unknown) {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = { path: new URL(String(input)).pathname, method: init?.method, body: JSON.parse(String(init?.body ?? "{}")) };
    sent.push(request);
    return Response.json(answer(request));
  }) as typeof fetch;
  return sent;
}

test("Daytona starts VMs in the picked region, also from a base snapshot, and names none when none is picked", async () => {
  const labels = { "sandbox-sdk": "1", "sandbox-sdk-key": "vm-1" };
  const sent = fakeFetch(() => ({ id: "sb1", state: "started", createdAt: "2026-12-24T00:00:00.000Z", labels }));
  const input = { key: "vm-1", size: sizeOf("daytona", "2x4"), labels: {}, ports: [] };
  const region = async (values: Record<string, string>) => {
    const driver = providers.daytona.open({ values: { apiKey: "dtn_test", ...values } });
    sent.length = 0;
    await driver.create(input);
    await driver.create(input, "vmbridge-base-1");
    return sent.filter((request) => request.method === "POST" && request.path === "/api/sandbox").map((request) => request.body.target);
  };
  expect(await region({})).toEqual([undefined, undefined]);
  expect(await region({ region: "eu" })).toEqual(["eu", "eu"]);
});

test("Railway starts new VMs in the picked region, and a checkpoint where it was made, as it refuses any other", async () => {
  const sent = fakeFetch(({ body }) =>
    String(body.query).startsWith("query") ? { data: { sandboxes: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } } : { errors: [{ message: "No VM is made in a test." }] },
  );
  const driver = providers.railway.open({ values: { token: "t", environmentId: "e", region: "asia-southeast1-eqsg3a" } });
  const input = { key: "vm-1", size: sizeOf("railway", "2x4"), labels: {}, ports: [] };
  const creates = async (create: () => Promise<unknown>) => {
    sent.length = 0;
    await create().catch(() => {});
    return sent.filter(({ body }) => String(body.query).trim().startsWith("mutation")).map(({ body }) => JSON.stringify(body.variables));
  };
  expect(await creates(() => driver.create(input))).toEqual([expect.stringContaining('"asia-southeast1-eqsg3a"')]);
  // A VM asleep since before the region was picked wakes from its checkpoint, as new VMs start from the base snapshot.
  for (const create of [() => driver.create(input, "base-checkpoint"), () => driver.wake({ ...input, sandboxId: "sb1", checkpoint: "sleep-checkpoint" })]) {
    const [restore] = await creates(create);
    expect(restore).toContain("-checkpoint");
    expect(restore).not.toContain("asia-southeast1");
  }
});

describe("saving a provider in Accounts", () => {
  test("drops its base snapshots only when the region changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-regions-"));
    const key = dashboardKey(dir);
    await key.set("correct horse battery");
    key.close();
    const bridge = await start({ dir, host: "127.0.0.1", port: 0 });
    const db = openDatabase(join(dir, "main.db"));
    try {
      const origin = `http://127.0.0.1:${bridge.port}`;
      const send = (method: string, path: string, body: unknown, cookie = "") =>
        fetch(`${origin}/admin/api${path}`, { method, headers: { origin, cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
      const cookie = (await send("POST", "/login", { key: "correct horse battery" })).headers.get("set-cookie")!.split(";")[0]!;
      const save = async (region: string) => expect((await send("PUT", "/providers/daytona", { values: { region } }, cookie)).status).toBe(200);
      // No key is saved, so nothing is asked of Daytona.
      new Settings(db).set("providers", ["daytona"]);
      const store = new Store(db, testEncryption);
      const snapshot = () => store.base("daytona", "2x4")?.snapshot;
      store.saveBase("daytona", "2x4", { snapshot: "base-default", createdAt: 1 });

      await save("");
      expect(snapshot()).toBe("base-default");
      await save("eu");
      expect(snapshot()).toBeNull();
      expect(store.retiredSnapshots("daytona")).toEqual(["base-default"]);

      store.saveBase("daytona", "2x4", { snapshot: "base-eu", createdAt: 2 });
      await save("eu");
      expect(snapshot()).toBe("base-eu");
      await save("");
      expect(snapshot()).toBeNull();
    } finally {
      db.close();
      await bridge.stop();
      rmSync(dir, { recursive: true, force: true });
    }
    // It starts a whole VM Bridge, which takes seconds on a busy machine.
  }, 30_000);
});
