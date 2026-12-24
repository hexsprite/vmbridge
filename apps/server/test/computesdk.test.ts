import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { computeSdkDriver, computeSdkProvider } from "../src/providers/computesdk.ts";
import { shape } from "../src/providers/types.ts";

interface Call {
  method: string;
  /** With its query. */
  path: string;
  headers: Headers;
  body: Record<string, unknown>;
}
type Answer = { status?: number; json?: unknown; events?: [name: string, data: unknown][] };
type Route = (call: Call) => Answer | undefined;

const hour = 60 * 60_000;
const input = { key: "vm-1", size: shape(4, 8), labels: { vmbridge: "b1" }, ports: [3773] };

const sandbox = (more: Record<string, unknown> = {}) => ({
  id: "box-1",
  label: "vmbridge=b1&sandbox-sdk=1&sandbox-sdk-key=vm-1",
  provider: "sail",
  status: "running",
  placement: { rateUsd: { perHour: 0.2 } },
  timeoutMs: 12 * hour,
  createdAt: new Date().toISOString(),
  pausedMs: 0,
  capabilities: { pause: true, extend: true },
  ...more,
});
const snapshot = (more: Record<string, unknown> = {}) => ({ id: "snap-1", provider: "sail", status: "ready", paths: ["/workspace", "/root"], ...more });
const refused = (status: number, code: string, details?: unknown) => ({ status, json: { error: "ComputeSDK's own words.", code, message: "ComputeSDK's own words.", details } });
const ended = (stdout = "", exitCode = 0): Answer => ({ events: [["stdout", { chunk: stdout }], ["exit", { exitCode }]] });

/** A fake ComputeSDK with one VM and one snapshot, whose user is root. `route` answers first, and every call is recorded. */
function fake(values: Record<string, string> = {}, route: Route = () => undefined) {
  const calls: Call[] = [];
  const usual: Route = ({ method, path, body }) => {
    if (path.endsWith("/commands")) return ended(String(body.command).includes("$HOME") ? "0:0 /root\n" : "");
    if (path.includes("/snapshots")) return { json: { snapshot: snapshot() } };
    if (method === "GET" && path.startsWith("/sandboxes?")) return { json: { sandboxes: [], nextCursor: null } };
    return { json: { sandbox: sandbox() } };
  };
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname, search } = new URL(String(url));
    const call = {
      method: init?.method ?? "GET",
      path: pathname.replace(/^\/api\/v1/, "") + search,
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init.body)) : {},
    };
    calls.push(call);
    const { status, json, events } = route(call) ?? usual(call)!;
    if (events) return new Response(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    return Response.json(json ?? {}, { status: status ?? 200 });
  };
  const driver = computeSdkDriver({ values: { apiKey: "csdk_secret", ...values } }, fetch);
  const sent = (method: string, path: string) => calls.filter((call) => call.method === method && call.path === path);
  const commands = () => calls.filter((call) => call.path.endsWith("/commands")).map((call) => String(call.body.command));
  return { driver, calls, sent, commands };
}

const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error as SandboxError);

afterEach(() => void setSystemTime());

describe("ComputeSDK creates", () => {
  test("with nothing picked ComputeSDK chooses, among its managed providers that work", async () => {
    const { driver, sent } = fake();
    expect((await driver.create(input)).id).toBe("box-1");

    const [create] = sent("POST", "/sandboxes");
    expect(create!.headers.get("authorization")).toBe("Bearer csdk_secret");
    expect(create!.body).toMatchObject({ byok: "off", size: "large", strategy: "auto", ports: [3773], timeoutMs: 12 * hour });
    expect(create!.body.ignore).toContain("railway");
    // ComputeSDK refuses empty lists, and settings that were not chosen are left to it.
    for (const name of ["only", "region", "regionMode", "minDiskGib", "requirePause", "snapshotId"]) expect(create!.body).not.toHaveProperty(name);
    expect(Object.fromEntries(new URLSearchParams(String(create!.body.label)))).toMatchObject({ vmbridge: "b1", "sandbox-sdk-key": "vm-1" });
  });

  test("every setting reaches the create, and a picked provider is used whatever is known of it", async () => {
    const { driver, sent } = fake({ providers: "railway,e2b", strategy: "cheapest", region: "us-east", regionMode: "prefer", minDisk: "20", sleep: "memory", longestRun: "4" });
    await driver.create(input);

    const { body } = sent("POST", "/sandboxes")[0]!;
    expect(body).toMatchObject({ only: ["railway", "e2b"], strategy: "cheapest", region: ["us-east"], regionMode: "prefer", minDiskGib: 20, requirePause: "memory", timeoutMs: 4 * hour });
    expect(body).not.toHaveProperty("ignore");
  });

  test("when a provider's VM does not start, it is deleted and another provider is tried", async () => {
    let creates = 0;
    const { driver, sent } = fake({}, ({ method, path }) => {
      if (method === "POST" && path === "/sandboxes" && ++creates === 1) return refused(503, "sandbox_create_unresolved", { sandboxId: "box-0" });
      if (method === "GET" && path === "/sandboxes/box-0") return { json: { sandbox: sandbox({ id: "box-0", provider: "uno" }) } };
    });
    expect((await driver.create(input)).id).toBe("box-1");

    expect(sent("POST", "/sandboxes")[1]!.body.ignore).toContain("uno");
    expect(sent("DELETE", "/sandboxes/box-0")).toHaveLength(1);
  });

  test("when the only provider picked fails, no other is used", async () => {
    const { driver, sent } = fake({ providers: "uno" }, ({ method, path }) => {
      if (method === "POST" && path === "/sandboxes") return refused(503, "sandbox_create_unresolved", { sandboxId: "box-0" });
      if (method === "GET" && path === "/sandboxes/box-0") return { json: { sandbox: sandbox({ id: "box-0", provider: "uno" }) } };
    });
    expect(await failure(driver.create(input))).toBeInstanceOf(SandboxError);
    expect(sent("POST", "/sandboxes")).toHaveLength(1);
  });

  test("new VMs have no base snapshot", () => {
    expect(fake().driver.snapshot).toBeUndefined();
  });
});

describe("ComputeSDK's market, for picking a provider", () => {
  const rate = (usd: number) => ({ usd, per: "hour" });
  const option = (provider: string, usd: number, account = "managed") => ({
    account,
    provider,
    sizes: [{ name: "large", rate: rate(usd) }, { name: "xlarge", rate: usd < 0.1 ? rate(usd * 2) : null }],
    maxTimeoutMs: null,
  });
  const options = [option("orble", 0.03), option("modal", 0.2), option("railway", 0.4), option("e2b", 0.1, "byok")];
  const run = (provider: string, p50: number | null) => ({ provider, taskCount: 1, successCount: p50 === null ? 0 : 1, latencyMs: p50 === null ? null : { p50 } });
  const market = (values: Record<string, string> = {}, tests: Answer = { json: { items: [] } }) =>
    fake(values, ({ path }) => {
      if (path === "/sandboxes/options") return { json: { options } };
      if (path.startsWith("/benchmarks/")) return tests;
    });

  test("has the managed providers that work, or the ones picked, with a price for each size they have", async () => {
    const { providers } = await market().driver.market!();
    expect(providers).toEqual([
      { id: "orble", name: "Orble", hourly: { "4x8": 0.03, "8x16": 0.06 } },
      { id: "modal", name: "Modal", hourly: { "4x8": 0.2 } },
    ]);
    const picked = await market({ providers: "railway,modal" }).driver.market!();
    expect(picked.providers.map(({ id }) => id)).toEqual(["modal", "railway"]);
  });

  test("has the middle of the latest build tests, and null for a provider that keeps failing them", async () => {
    const items = [
      { participants: [run("orble", 50_000), run("modal", null), run("uno", null)] },
      { participants: [run("orble", 90_000), run("modal", null)] },
      { participants: [run("orble", 40_000), run("modal", 60_000)] },
    ];
    // One failed run says too little about Uno.
    expect((await market({}, { json: { items } }).driver.market!()).builds).toEqual({ orble: 50, modal: null });
  });

  test("goes on without the build tests, and is asked for once", async () => {
    const { driver, sent } = market({}, { status: 404, json: { error: "Gone.", code: "not_found", message: "Gone." } });
    expect(await driver.market!()).toMatchObject({ builds: {} });
    await driver.market!();
    expect(sent("GET", "/sandboxes/options")).toHaveLength(1);
  });

  test("a VM for one provider is created only there, whatever is picked in the settings", async () => {
    const { driver, sent } = fake({ providers: "e2b", minDisk: "20" });
    await driver.create({ ...input, at: "modal" });
    expect(sent("POST", "/sandboxes")[0]!.body).toMatchObject({ only: ["modal"], minDiskGib: 20 });
  });
});

describe("ComputeSDK addresses", () => {
  const own = "https://3773-box.example/";
  const tunnel = "https://box.compute.ngrok.dev/";
  /** The provider has its own address (none: it has no such thing), and the tunnel is up from the second time asked. */
  const addresses = (provider: string, ownUrl?: string) => {
    let asked = 0;
    let status = "running";
    const faked = fake({ sleep: "files" }, ({ method, path }) => {
      if (path === "/sandboxes/box-1/pause") status = "paused";
      if (path === "/sandboxes/box-1/resume") status = "running";
      if (path === "/sandboxes/box-1") return { json: { sandbox: sandbox({ provider, status }) } };
      if (!path.startsWith("/sandboxes/box-1/urls")) return;
      const url = method === "GET" && ++asked > 1 ? tunnel : ownUrl;
      return url ? { json: { url } } : refused(502, "upstream_error");
    });
    return { ...faked, address: async () => (await (await faked.driver.connect("box-1")).preview(3773)).url };
  };

  test("a provider's own is used where it works, as a pause can end the tunnel, and it is asked for again after one", async () => {
    const { driver, sent, address } = addresses("e2b", own);
    expect([await address(), await address()]).toEqual([own, own]);
    expect(sent("POST", "/sandboxes/box-1/urls").map(({ body }) => body)).toEqual([{ port: 3773 }]);

    await driver.sleep(await driver.connect("box-1"));
    await driver.wake({ ...input, sandboxId: "box-1", checkpoint: null });
    expect(await address()).toBe(own);
    expect(sent("POST", "/sandboxes/box-1/urls")).toHaveLength(2);
  });

  test("with any other provider the tunnel is waited for, whether it has its own address or not", async () => {
    expect(await Promise.all([addresses("sprites", own).address(), addresses("uno").address()])).toEqual([tunnel, tunnel]);
  });
});

describe("ComputeSDK sleep", () => {
  test("saves the files without the tools, and deletes the VM only once they are safe", async () => {
    let reads = 0;
    const { driver, calls, sent, commands } = fake({}, ({ method, path }) => {
      if (method === "POST" && path.endsWith("/snapshots")) return { json: { snapshot: snapshot({ status: "creating" }) } };
      if (path === "/snapshots/snap-1") return { json: { snapshot: snapshot({ status: ++reads === 1 ? "creating" : "ready" }) } };
    });
    expect(await driver.sleep(await driver.connect("box-1"))).toEqual({ checkpoint: "snap-1" });

    expect(sent("POST", "/sandboxes/box-1/snapshots")[0]!.body.paths).toEqual(["/workspace", "/root"]);
    expect(commands().at(-1)).toMatch(/rm -rf \/workspace\/\.vmbridge\/npm .*setup-stamp/);
    const order = calls.map((call) => `${call.method} ${call.path}`);
    expect(order.lastIndexOf("GET /snapshots/snap-1")).toBeLessThan(order.indexOf("DELETE /sandboxes/box-1"));
  });

  test("programs may still run after a pause, chosen or not, and never after a wake from a snapshot", () => {
    for (const sleep of ["snapshot", "files", "memory"]) {
      const { driver } = fake({ sleep });
      expect([driver.keepsMemory!(null), driver.keepsMemory!("snap-1")]).toEqual([true, false]);
    }
  });

  test("a user who is not root has /workspace saved from the home folder, which the wake moves back", async () => {
    const { driver, sent, commands } = fake({}, ({ method, path, body }) => {
      if (path.endsWith("/commands") && String(body.command).includes("$HOME")) return ended("1000:1000 /home/user\n");
      if (method === "GET" && path === "/snapshots/snap-1") return { json: { snapshot: snapshot({ paths: ["/home/user"] }) } };
    });
    const { checkpoint } = await driver.sleep(await driver.connect("box-1"));
    expect(sent("POST", "/sandboxes/box-1/snapshots")[0]!.body.paths).toEqual(["/home/user"]);
    expect(commands().at(-1)).toContain("cp -al /workspace");

    await driver.wake({ ...input, sandboxId: "box-1", checkpoint: checkpoint! });
    expect(commands().join("\n")).toContain("root cp -alf");
  });

  test("a delete that fails afterwards does not lose what was saved", async () => {
    const { driver } = fake({}, ({ method, path }) => (method === "DELETE" && path === "/sandboxes/box-1" ? refused(500, "upstream_error") : undefined));
    expect(await driver.sleep(await driver.connect("box-1"))).toEqual({ checkpoint: "snap-1" });
  });

  test("what was saved is told before the VM is deleted, so a stop in between does not lose it", async () => {
    const { driver, sent } = fake();
    let deletes: number | undefined;
    await driver.sleep(await driver.connect("box-1"), (checkpoint) => {
      expect(checkpoint).toBe("snap-1");
      deletes = sent("DELETE", "/sandboxes/box-1").length;
    });
    expect(deletes).toBe(0);
    expect(sent("DELETE", "/sandboxes/box-1")).toHaveLength(1);
  });

  test("a save goes on when asking how far it is fails", async () => {
    let reads = 0;
    const { driver, sent } = fake({}, ({ method, path }) => {
      if (method === "POST" && path.endsWith("/snapshots")) return { json: { snapshot: snapshot({ status: "creating" }) } };
      if (path === "/snapshots/snap-1" && ++reads === 1) return refused(400, "upstream_error");
    });
    expect(await driver.sleep(await driver.connect("box-1"))).toEqual({ checkpoint: "snap-1" });
    expect(sent("POST", "/sandboxes/box-1/snapshots")).toHaveLength(1);
  });

  test("a VM that cannot be saved is paused, never deleted", async () => {
    const { driver, sent } = fake({}, ({ path }) => (path.includes("/snapshots") ? { json: { snapshot: snapshot({ status: "failed" }) } } : undefined));
    expect(await driver.sleep(await driver.connect("box-1"))).toEqual({});
    expect(sent("POST", "/sandboxes/box-1/pause")).toHaveLength(1);
    expect(sent("DELETE", "/sandboxes/box-1")).toHaveLength(0);
  });

  test("a save's ID is told before it is done, so that one that fails or is cut short can be deleted", async () => {
    const told: string[] = [];
    const { driver } = fake({}, ({ method, path }) => {
      if (method === "POST" && path.endsWith("/snapshots")) return { json: { snapshot: snapshot({ status: "creating" }) } };
      if (path === "/snapshots/snap-1") {
        expect(told).toEqual(["snap-1"]);
        return { json: { snapshot: snapshot({ status: "failed" }) } };
      }
    });
    expect(await driver.sleep(await driver.connect("box-1"), undefined, (id) => void told.push(id))).toEqual({});
    expect(told).toEqual(["snap-1"]);
  });

  test("deleting a snapshot that is gone already is no error, and any other failure is", async () => {
    const answers = [refused(404, "not_found"), refused(400, "upstream_error")];
    const { driver } = fake({}, ({ method, path }) => (method === "DELETE" && path === "/snapshots/snap-1" ? answers.shift() : undefined));
    await driver.deleteCheckpoint("snap-1");
    expect(await failure(driver.deleteCheckpoint("snap-1"))).toBeDefined();
  });

  test("a VM that can be neither saved nor paused stays awake", async () => {
    const { driver, sent } = fake({}, ({ method, path }) => {
      if (path.includes("/snapshots")) return { json: { snapshot: snapshot({ status: "failed" }) } };
      if (method === "GET" && path === "/sandboxes/box-1") return { json: { sandbox: sandbox({ capabilities: { pause: false, extend: false } }) } };
    });
    const error = await failure(driver.sleep(await driver.connect("box-1")));
    expect(error?.message).toContain("could not save the VM's files");
    expect(sent("DELETE", "/sandboxes/box-1")).toHaveLength(0);
  });

  test("with pausing chosen a VM is paused, unless ComputeSDK deletes it within the hour", async () => {
    const paused = fake({ sleep: "files" });
    expect(await paused.driver.sleep(await paused.driver.connect("box-1"))).toEqual({});

    const ending = fake({ sleep: "files" }, ({ method, path }) => (method === "GET" && path === "/sandboxes/box-1" ? { json: { sandbox: sandbox({ timeoutMs: hour / 2 }) } } : undefined));
    expect(await ending.driver.sleep(await ending.driver.connect("box-1"))).toEqual({ checkpoint: "snap-1" });
  });
});

describe("ComputeSDK wake", () => {
  const wake = { ...input, sandboxId: "box-0", checkpoint: "snap-1" };

  test("a saved VM goes back to its own provider, whatever is picked now, in the region set now", async () => {
    const { driver, sent } = fake({ providers: "e2b", region: "us-west", minDisk: "40" });
    await driver.wake(wake);
    const { body } = sent("POST", "/sandboxes")[0]!;
    expect(body).toMatchObject({ only: ["sail"], snapshotId: "snap-1", size: "large", region: ["us-west"], regionMode: "only" });
    expect(body).not.toHaveProperty("minDiskGib");
  });

  test("where its provider does not have that region, it is not started elsewhere, and the error says what to change", async () => {
    const { driver, sent } = fake({ region: "us-west" }, ({ method, path }) => (method === "POST" && path === "/sandboxes" ? refused(404, "no_provider_fits") : undefined));
    const error = await failure(driver.wake(wake));
    expect(error?.message).toContain("Sail, which has this VM's files, cannot start it in the region set in Accounts");
    // Not "not_found", which would drop the VM.
    expect(error?.code).toBe("unsupported");
    expect(sent("POST", "/sandboxes")).toHaveLength(1);
  });

  test("it still wakes when a longer run is chosen now than its provider allows", async () => {
    const { driver, sent } = fake({ longestRun: "168" }, ({ method, path, body }) =>
      method === "POST" && path === "/sandboxes" && Number(body.timeoutMs) > 24 * hour ? refused(400, "no_provider_fits", { providers: [{ provider: "sail", maxTimeoutMs: 24 * hour }] }) : undefined,
    );
    expect((await driver.wake(wake)).id).toBe("box-1");
    expect(sent("POST", "/sandboxes").map((call) => call.body.timeoutMs)).toEqual([168 * hour, 24 * hour]);
  });

  test("a snapshot deleted at ComputeSDK is reported as gone", async () => {
    const { driver } = fake({}, ({ path }) => (path === "/snapshots/snap-1" ? { json: { snapshot: snapshot({ status: "deleted" }) } } : undefined));
    expect(await failure(driver.wake(wake))).toMatchObject({ code: "not_found" });
  });
});

describe("ComputeSDK's longest run", () => {
  test("is extended while agents work", async () => {
    const createdAt = new Date().toISOString();
    const { driver, sent } = fake({}, ({ path }) => (path === "/sandboxes/box-1" ? { json: { sandbox: sandbox({ createdAt }) } } : undefined));
    const box = await driver.connect("box-1");
    await driver.keepAlive(box);
    expect(sent("POST", "/sandboxes/box-1/extend")).toHaveLength(0);

    setSystemTime(Date.now() + 7 * hour);
    await driver.keepAlive(box);
    expect(Number(sent("POST", "/sandboxes/box-1/extend")[0]!.body.timeoutMs) / hour).toBeCloseTo(19, 1);
  });

  test("is asked for again after a failed extend, but not at once", async () => {
    const createdAt = new Date().toISOString();
    let tries = 0;
    const { driver, sent } = fake({}, ({ path }) => {
      if (path.endsWith("/extend") && ++tries === 1) return refused(500, "upstream_error");
      if (path.startsWith("/sandboxes/box-1")) return { json: { sandbox: sandbox({ createdAt, timeoutMs: path.endsWith("/extend") ? 19 * hour : 12 * hour }) } };
    });
    const box = await driver.connect("box-1");
    const asked = () => sent("POST", "/sandboxes/box-1/extend").length;
    setSystemTime(Date.now() + 7 * hour);
    await driver.keepAlive(box);
    const afterOne = asked();
    await driver.keepAlive(box);
    expect(asked()).toBe(afterOne);
    setSystemTime(Date.now() + 11 * 60_000);
    await driver.keepAlive(box);
    expect(asked()).toBe(afterOne + 1);
  });

  test("stays extended when another extend asked for at the same time fails", async () => {
    const createdAt = new Date().toISOString();
    let asked = 0;
    const { driver } = fake({}, ({ path }) => {
      if (path.endsWith("/extend") && ++asked === 2) return refused(400, "invalid_request");
      if (path.startsWith("/sandboxes/box-1")) return { json: { sandbox: sandbox({ createdAt, timeoutMs: path.endsWith("/extend") ? 19 * hour : 12 * hour }) } };
    });
    const box = await driver.connect("box-1");
    await driver.keepAlive(box);
    setSystemTime(Date.now() + 7 * hour);
    await Promise.all([driver.keepAlive(box), driver.keepAlive(box)]);
    expect(asked).toBe(2);
    setSystemTime(Date.now() + 4.9 * hour);
    expect(await driver.ending!(box)).toBe(false);
  });

  test("where it cannot be extended, the VM is due for a new machine shortly before the end", async () => {
    const createdAt = new Date().toISOString();
    const { driver } = fake({}, ({ path }) => {
      if (path.endsWith("/extend")) return refused(400, "invalid_request");
      if (path === "/sandboxes/box-1") return { json: { sandbox: sandbox({ createdAt }) } };
    });
    const box = await driver.connect("box-1");
    setSystemTime(Date.now() + 11 * hour);
    await driver.keepAlive(box);
    expect(await driver.ending!(box)).toBe(false);
    setSystemTime(Date.now() + 0.9 * hour);
    expect(await driver.ending!(box)).toBe(true);
  });
});

describe("a ComputeSDK VM about to be deleted", () => {
  /** One with 14 minutes left, whose first `failing` saves fail. */
  const ending = (failing: number, pause: boolean) => {
    const createdAt = new Date(Date.now() - 12 * hour + 14 * 60_000).toISOString();
    let saves = 0;
    return fake({}, ({ method, path }) => {
      if (method === "GET" && path === "/sandboxes/box-1") return { json: { sandbox: sandbox({ createdAt, capabilities: { pause, extend: false } }) } };
      if (method === "POST" && path.endsWith("/snapshots")) return { json: { snapshot: snapshot({ status: ++saves <= failing ? "failed" : "ready" }) } };
    });
  };

  test("is saved on a second try", async () => {
    const { driver } = ending(1, false);
    expect(await driver.sleep(await driver.connect("box-1"))).toEqual({ checkpoint: "snap-1" });
  });

  test("is paused when it cannot be saved, and is due again once awake", async () => {
    const { driver, sent } = ending(2, true);
    const box = await driver.connect("box-1");
    expect(await driver.sleep(box)).toEqual({});
    expect(sent("POST", "/sandboxes/box-1/pause")).toHaveLength(1);
    expect(await driver.ending!(box)).toBe(true);
  });

  test("is left running when it can be neither saved nor paused, rather than stopped again and again", async () => {
    const { driver, sent } = ending(2, false);
    const box = await driver.connect("box-1");
    expect(await driver.ending!(box)).toBe(true);
    expect((await failure(driver.sleep(box)))?.message).toContain("could not save the VM's files");
    // Reconnecting to it, as the hub then does, does not make it due again.
    await driver.wake({ ...input, sandboxId: "box-1", checkpoint: null });
    expect(await driver.ending!(box)).toBe(false);
    expect(sent("DELETE", "/sandboxes/box-1")).toHaveLength(0);
  });

  for (const during of [false, true]) {
    test(`is tried again before its new end, once extended ${during ? "while" : "after"} it could not be saved`, async () => {
      const createdAt = new Date(Date.now() - 12 * hour + 14 * 60_000).toISOString();
      let timeoutMs = 12 * hour;
      let onSave = () => {};
      const { driver } = fake({}, ({ method, path }) => {
        if (path.endsWith("/extend")) timeoutMs = 24 * hour;
        if (path === "/sandboxes/box-1" || path.endsWith("/extend")) return { json: { sandbox: sandbox({ createdAt, timeoutMs, capabilities: { pause: false, extend: true } }) } };
        if (method === "POST" && path.endsWith("/snapshots")) {
          onSave();
          return { json: { snapshot: snapshot({ status: "failed" }) } };
        }
      });
      const box = await driver.connect("box-1");
      let extended: Promise<void> | undefined;
      if (during) onSave = () => void (extended ??= driver.keepAlive(box));
      await failure(driver.sleep(box));
      if (!during) expect(await driver.ending!(box)).toBe(false);
      await (extended ?? driver.keepAlive(box));
      expect(await driver.ending!(box)).toBe(false);
      setSystemTime(Date.now() + 12 * hour);
      expect(await driver.ending!(box)).toBe(true);
    });
  }
});

describe("ComputeSDK commands", () => {
  test("output and the exit code come from the event stream, and stdin never reaches the command line", async () => {
    const { driver, sent, commands } = fake({}, ({ path, body }) =>
      path.endsWith("/commands") && String(body.command).includes("cat; exit 3") ? { events: [["stdout", { chunk: "a" }], ["stderr", { chunk: "b" }], ["stdout", { chunk: "c" }], ["exit", { exitCode: 3 }]] } : undefined,
    );
    const result = await (await driver.connect("box-1")).run("cat; exit 3", { stdin: "a sign-in" });
    expect(result).toMatchObject({ stdout: "ac", stderr: "b", exitCode: 3 });
    expect(commands().join()).not.toContain("a sign-in");
    expect(sent("POST", "/sandboxes/box-1/files")[0]!.body.content).toBe("a sign-in");
  });

  test("a file refused just after a wake is written again, but not one ComputeSDK refuses for good", async () => {
    const answers = [refused(502, "upstream_error"), undefined, refused(400, "invalid_request")];
    const { driver, sent } = fake({}, ({ path }) => (path.endsWith("/files") ? answers.shift() : undefined));
    const box = await driver.connect("box-1");
    await box.files.write("/tmp/a", "hi");
    expect(sent("POST", "/sandboxes/box-1/files")).toHaveLength(2);
    expect(await failure(box.files.write("/tmp/a", "hi"))).toBeInstanceOf(SandboxError);
    expect(sent("POST", "/sandboxes/box-1/files")).toHaveLength(3);
  });

  test("a command ComputeSDK lost is an error, not a success", async () => {
    const { driver } = fake({}, ({ path }) => (path.endsWith("/commands") ? { events: [["error", { error: "runner request failed" }]] } : undefined));
    expect((await failure((await driver.connect("box-1")).run("true")))?.message).toContain("runner request failed");
  });
});

describe("ComputeSDK account", () => {
  test("a refused key and too little credit say what to do, without the key", async () => {
    const key = await failure(fake({}, () => refused(401, "unauthorized")).driver.verify());
    expect(key?.message).toContain("refused the API key");
    expect(key?.message).not.toContain("csdk_secret");

    const credit = await failure(fake({}, () => ({ json: { plan: { ok: false, reason: "insufficient_credits", requiredHoldUsd: 3.974 } } })).driver.verify());
    expect(credit).toMatchObject({ code: "quota" });
    expect(credit?.message).toContain("$3.97");
  });

  test("checking the settings creates nothing", async () => {
    const { driver, calls } = fake({ providers: "e2b" }, () => ({ json: { plan: { ok: true } } }));
    await driver.verify();
    expect(calls.map((call) => call.body)).toEqual([expect.objectContaining({ dryRun: true, byok: "off", only: ["e2b"] })]);
  });

  test("the provider list has the managed ones, with prices and known problems", async () => {
    const option = (account: string, provider: string, usd?: number) => ({ account, provider, sizes: usd ? [{ name: "large", rate: { usd, per: "hour" } }] : [] });
    const { driver } = fake({}, () => ({ json: { options: [option("managed", "e2b", 0.331), option("byok", "aws", 0.1), option("managed", "railway", 0.05), option("managed", "agent37")] } }));
    expect(await driver.options("providers")).toEqual([
      { value: "e2b", label: "E2B", detail: "$0.33/h" },
      { value: "railway", label: "Railway", detail: "cannot sleep" },
      { value: "agent37", label: "Agent37", detail: "No 4 vCPU, 8 GB" },
    ]);
  });

  test("only the key is asked for up front", () => {
    expect(computeSdkProvider.fields.filter((field) => !field.advanced).map((field) => field.key)).toEqual(["apiKey"]);
    expect(computeSdkProvider.fields.filter((field) => field.advanced && field.required)).toEqual([]);
  });
});
