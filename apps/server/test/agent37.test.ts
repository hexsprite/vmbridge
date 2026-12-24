import { afterEach, describe, expect, test } from "bun:test";
import { agent37Preview } from "../src/providers/agent37.ts";
import { providers, sizeOf } from "../src/providers/index.ts";

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: Record<string, unknown>;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A fake Agent37 API on the global fetch, which the SDK adapter uses: `route` answers each call, and every call is recorded. */
function fakeAgent37(route: (call: Call) => unknown) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", url: new URL(String(input)), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body ?? "{}")) };
    calls.push(call);
    return Response.json(route(call));
  }) as typeof fetch;
  return calls;
}

const instance = (id: string, metadata: Record<string, unknown>) => ({ id, status: "running", metadata, created: 1781222400 });

describe("Agent37 VMs", () => {
  /** Makes any VM asked for at once, with the metadata it was asked with. */
  function creating() {
    let metadata: Record<string, unknown> = {};
    return fakeAgent37((call) => {
      if (call.url.host === "sandbox.agent37.app") return { exit_code: 0, stdout: "", stderr: "" };
      // The SDK first looks for a VM an earlier attempt made under the same key.
      if (call.method === "GET" && call.url.pathname === "/v1/instances") return { data: [] };
      if (call.method === "POST") metadata = call.body.metadata as Record<string, unknown>;
      if (call.method === "PATCH") metadata = call.body.metadata as Record<string, unknown>;
      return instance("ab12cd34ef", metadata);
    });
  }

  test("a new VM gets the size's shape and sleeps itself after an hour without traffic, in case VM Bridge is down", async () => {
    const calls = creating();
    const driver = providers.agent37.open({ values: { apiKey: "sk_live_secret" } });
    const box = await driver.create({ key: "vm-1", size: sizeOf("agent37", "4x8"), labels: { vmbridge: "b1" }, ports: [3773] });

    expect(box.id).toBe("ab12cd34ef");
    const create = calls.find((call) => call.method === "POST" && call.url.pathname === "/v1/instances")!;
    expect(create.headers.get("authorization")).toBe("Bearer sk_live_secret");
    expect(create.body).toMatchObject({
      template: "agent37-base",
      type: "default",
      resources: { cpu: 4, memory: 8 },
      auto_sleep: true,
      idle_timeout_seconds: 3600,
      metadata: { vmbridge: "b1", sandbox_sdk_key: "vm-1" },
    });
    expect(create.body.region).toBeUndefined();
  });

  test("a new VM outside the US is the vm type, the only one Agent37 has there", async () => {
    const calls = creating();
    for (const region of ["eu", "ap-south"]) {
      calls.length = 0;
      await providers.agent37.open({ values: { apiKey: "sk_live_secret", region } }).create({ key: "vm-1", size: sizeOf("agent37", "4x8"), labels: {}, ports: [3773] });
      const create = calls.find((call) => call.method === "POST" && call.url.pathname === "/v1/instances")!;
      expect(create.body).toMatchObject({ region, type: "vm", resources: { cpu: 4, memory: 8, disk: 6 }, auto_sleep: true });
    }
  });

  test("a VM keeps the price of its own region, whichever one new VMs go to", async () => {
    const shapes = {
      us: { type: "default", region: "us", resources: { cpu: 4, memory: 8, disk: 6 } },
      eu: { type: "vm", region: "eu", resources: { cpu: 4, memory: 8, disk: 6 } },
      mumbai: { type: "vm", region: "ap-south", resources: { cpu: 2, memory: 4, disk: 4 } },
    };
    fakeAgent37((call) => ({ ...instance("x", {}), ...shapes[call.url.pathname.split("/").pop() as keyof typeof shapes] }));
    for (const region of ["", "eu"]) {
      const driver = providers.agent37.open({ values: { apiKey: "sk_live_secret", region } });
      // The published price and the size's own label, as before regions.
      expect(await driver.machine!("us")).toMatchObject({ machine: null, runningHourly: null, asleepHourly: null });
      // Agent37 lists these two VMs at $22.48 and $11.32 for 730 hours, with $0.48 and $0.32 of it for the disk.
      const eu = await driver.machine!("eu");
      expect(eu.machine).toBe("4 vCPU, 8 GB, Europe");
      expect([eu.runningHourly! * 730, eu.asleepHourly! * 730]).toEqual([expect.closeTo(22.48, 6), expect.closeTo(0.48, 6)]);
      const mumbai = await driver.machine!("mumbai");
      expect(mumbai.machine).toBe("2 vCPU, 4 GB, Mumbai");
      expect([mumbai.runningHourly! * 730, mumbai.asleepHourly! * 730]).toEqual([expect.closeTo(11.32, 6), expect.closeTo(0.32, 6)]);
    }
  });

  test("T3's port is reached with the key in a header, on a URL that never expires and needs no API call", async () => {
    const calls = fakeAgent37(() => instance("ab12cd34ef", { sandbox_sdk_id: "ab12cd34ef" }));
    const box = await providers.agent37.open({ values: { apiKey: "sk_live_secret" } }).connect("ab12cd34ef");
    const before = calls.length;

    expect(await box.preview(3773)).toEqual({ url: "https://ab12cd34ef-3773.agent37.app", headers: { "X-Agent37-Key": "sk_live_secret" } });
    expect(calls.length).toBe(before);
  });

  test("a VM awake when a new key is saved uses it for commands, new previews and previews already kept", async () => {
    const calls = fakeAgent37(() => instance("ab12cd34ef", { sandbox_sdk_id: "ab12cd34ef" }));
    let saved = { apiKey: "sk_live_old" };
    const box = await providers.agent37.open({ values: saved, latest: () => saved }).connect("ab12cd34ef");
    const kept = await box.preview(3773);
    saved = { apiKey: "sk_live_new" };

    // Only the key it sends matters here, not the fake's answer.
    await box.run("true").catch(() => {});
    const exec = calls.find((call) => call.url.host === "sandbox.agent37.app");
    expect(exec?.headers.get("x-agent37-key")).toBe("sk_live_new");
    expect(new Headers((await box.preview(3773)).headers).get("x-agent37-key")).toBe("sk_live_new");
    expect(new Headers(kept.headers).get("x-agent37-key")).toBe("sk_live_new");
  });

  test("a VM awake when the key is removed stops using it for commands, new previews and previews already kept", async () => {
    const calls = fakeAgent37(() => instance("ab12cd34ef", { sandbox_sdk_id: "ab12cd34ef" }));
    let saved: Record<string, string> = { apiKey: "sk_live_old" };
    const driver = providers.agent37.open({ values: saved, latest: () => saved });
    const box = await driver.connect("ab12cd34ef");
    const kept = await box.preview(3773);
    const before = calls.length;
    saved = {};

    const refused = { code: "auth", message: expect.stringContaining("Add an Agent37 API key in Accounts.") };
    await expect(Promise.resolve(box.run("true"))).rejects.toMatchObject(refused);
    await expect(driver.connect("ab12cd34ef")).rejects.toMatchObject(refused);
    expect(calls.length).toBe(before);
    // Headers are also read outside requests, so a missing key must not make reading them throw.
    expect(new Headers((await box.preview(3773)).headers).get("x-agent37-key")).toBe("");
    expect(new Headers(kept.headers).get("x-agent37-key")).toBe("");
  });

  test("an instance ID that would move the key off agent37.app is refused", () => {
    for (const id of ["evil.com/x?", "a.b", "ab12-cd", ""]) {
      expect(() => agent37Preview(() => "sk_live_secret", id, 3773)).toThrow("instance ID");
    }
  });
});
