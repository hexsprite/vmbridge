import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/bun/sqlite.ts";
import { dashboardKey, databasePath, start } from "../src/index.ts";
import { boat, boatCredentials, boatProvider } from "../src/providers/boat.ts";
import { BoatSignIn, boatClientId } from "../src/providers/boat-sign-in.ts";
import type { CreateVm, Credentials, Driver, WakeVm } from "../src/providers/types.ts";
import { GET as relay } from "../../landing/app/boat/callback/route.ts";

/** Secrets kept in memory, as the database would keep them. */
function memorySecrets() {
  const values = new Map<string, string>();
  return {
    values,
    get: (name: string) => values.get(name),
    set: (name: string, value: string | null) => void (value ? values.set(name, value) : values.delete(name)),
  };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const tokens = (n: number) => ({ access_token: `boat_access_${n}`, refresh_token: `boatrt_${n}`, token_type: "Bearer", expires_in: 3600 });
const form = (init: RequestInit) => new URLSearchParams(String(init.body));

/** Starts a connect and finishes it the way Boat's page would come back. */
async function connected(fetcher: (url: string, init: RequestInit) => Promise<Response>) {
  const secrets = memorySecrets();
  const signIn = new BoatSignIn(secrets, fetcher);
  const authorize = new URL(await signIn.start("https://bridge.example.ts.net", "/dashboard?view=accounts"));
  await signIn.finish(new URLSearchParams({ code: "code_1", state: authorize.searchParams.get("state")!, iss: "https://boat.dev" }));
  return { secrets, signIn, authorize };
}

/** Moves the saved access token to just before it expires, as an hour later. */
function expireSoon(secrets: ReturnType<typeof memorySecrets>) {
  const saved = JSON.parse(secrets.values.get("provider.boat.signIn")!);
  secrets.values.set("provider.boat.signIn", JSON.stringify({ ...saved, expiresAt: Date.now() + 60_000, refreshedAt: Date.now() - 3_600_000 }));
}

describe("Boat sign-in", () => {
  test("a connect sends Boat a PKCE challenge, and the callback trades the code with its verifier", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const { signIn, authorize } = await connected(async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/oauth2/token")) return json(tokens(1));
      return json({ ok: true, user: { login: "someone", email: "someone@example.com" } });
    });

    const params = authorize.searchParams;
    expect(params.get("client_id")).toBe(boatClientId);
    expect(params.get("code_challenge_method")).toBe("S256");
    // No environments (whose secrets come with them). Full delete, so VMs an API key made stay deletable.
    const scope = params.get("scope")!.split(" ");
    expect(scope).not.toContainAnyValues(["environment.read", "sandbox.delete-own"]);
    expect(scope).toContain("sandbox.delete");
    // The callback page finds the install from the state alone.
    expect(atob(params.get("state")!.split(".")[0]!.replaceAll("-", "+").replaceAll("_", "/"))).toBe("https://bridge.example.ts.net");

    const exchange = form(calls[0]!.init);
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("client_secret")).toBeNull();
    const challenge = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(exchange.get("code_verifier")!)));
    expect(Buffer.from(challenge).toString("base64url")).toBe(params.get("code_challenge")!);

    expect(signIn.status()).toEqual({ connected: true, account: "someone@example.com" });
    expect(await signIn.token()).toBe("boat_access_1");
  });

  test("a callback with another state connects nothing, and a state works only once", async () => {
    const secrets = memorySecrets();
    const signIn = new BoatSignIn(secrets, async () => json(tokens(1)));
    const state = new URL(await signIn.start("https://bridge.example", "/dashboard")).searchParams.get("state")!;

    await expect(signIn.finish(new URLSearchParams({ code: "c", state: `${state}x` }))).rejects.toThrow("not for this VM Bridge");
    expect(signIn.status().connected).toBe(false);
    // A stranger's link does not spoil the person's own.
    expect(await signIn.finish(new URLSearchParams({ code: "c", state }))).toBe("/dashboard");
    await expect(signIn.finish(new URLSearchParams({ code: "c", state }))).rejects.toThrow("not for this VM Bridge");
  });

  test("requests that all find the token expiring share one refresh, and the rotated refresh token replaces the old", async () => {
    let refreshes = 0;
    const sent: string[] = [];
    const { secrets, signIn } = await connected(async (url, init) => {
      if (!url.endsWith("/oauth2/token")) return json({ user: { login: "a" } });
      if (form(init).get("grant_type") === "authorization_code") return json(tokens(1));
      refreshes++;
      sent.push(form(init).get("refresh_token")!);
      await Bun.sleep(20);
      return json(tokens(2));
    });
    expireSoon(secrets);

    expect(await Promise.all([signIn.token(), signIn.token(), signIn.token()])).toEqual(["boat_access_2", "boat_access_2", "boat_access_2"]);
    expect(refreshes).toBe(1);
    expect(sent).toEqual(["boatrt_1"]);
    expect(JSON.parse(secrets.values.get("provider.boat.signIn")!).refreshToken).toBe("boatrt_2");
  });

  test("a refresh whose answer was lost is sent again unchanged", async () => {
    const sent: string[] = [];
    const { secrets, signIn } = await connected(async (url, init) => {
      if (!url.endsWith("/oauth2/token")) return json({ user: { login: "a" } });
      if (form(init).get("grant_type") === "authorization_code") return json(tokens(1));
      sent.push(String(init.body));
      if (sent.length === 1) throw new TypeError("fetch failed");
      return json(tokens(2));
    });
    expireSoon(secrets);

    expect(await signIn.token()).toBe("boat_access_2");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]!);
  });

  test("the daily job refreshes only a connection nothing has used for a day", async () => {
    let refreshes = 0;
    const { secrets, signIn } = await connected(async (url, init) => {
      if (!url.endsWith("/oauth2/token")) return json({ user: { login: "a" } });
      if (form(init).get("grant_type") === "authorization_code") return json(tokens(1));
      refreshes++;
      return json(tokens(2));
    });
    await signIn.keepFresh();
    expect(refreshes).toBe(0);

    const saved = JSON.parse(secrets.values.get("provider.boat.signIn")!);
    secrets.values.set("provider.boat.signIn", JSON.stringify({ ...saved, refreshedAt: Date.now() - 25 * 3_600_000 }));
    await signIn.keepFresh();
    expect(refreshes).toBe(1);
    expect(await signIn.token()).toBe("boat_access_2");
  });

  test("a disconnect while a refresh is on its way is not undone by the refresh's answer", async () => {
    let answer = () => {};
    const { secrets, signIn } = await connected(async (url, init) => {
      if (url.endsWith("/oauth2/revoke")) return new Response(null, { status: 200 });
      if (!url.endsWith("/oauth2/token")) return json({ user: { login: "a" } });
      if (form(init).get("grant_type") === "authorization_code") return json(tokens(1));
      await new Promise<void>((resolve) => (answer = resolve));
      return json(tokens(2));
    });
    expireSoon(secrets);
    const refresh = signIn.refresh();
    await Bun.sleep(5);
    expect(await signIn.disconnect()).toBe(true);
    answer();
    await refresh;
    expect(signIn.status().connected).toBe(false);
  });

  test("connecting again gives up the earlier connection's access on Boat", async () => {
    const revoked: string[] = [];
    let n = 0;
    const fetcher = async (url: string, init: RequestInit) => {
      if (url.endsWith("/oauth2/revoke")) {
        revoked.push(form(init).get("token")!);
        return new Response(null, { status: 200 });
      }
      if (url.endsWith("/oauth2/token")) return json(tokens(++n));
      return json({ user: { login: "a" } });
    };
    const { signIn } = await connected(fetcher);
    const state = new URL(await signIn.start("https://bridge.example.ts.net", "/dashboard")).searchParams.get("state")!;
    await signIn.finish(new URLSearchParams({ code: "code_2", state }));
    expect(revoked).toEqual(["boatrt_1"]);
    expect(await signIn.token()).toBe("boat_access_2");
  });

  test("a resend whose wait ran past Boat's minute is not sent", async () => {
    let refreshes = 0;
    const { secrets, signIn } = await connected(async (url, init) => {
      if (!url.endsWith("/oauth2/token")) return json({ user: { login: "a" } });
      if (form(init).get("grant_type") === "authorization_code") return json(tokens(1));
      refreshes++;
      // The process stalls while it waits to resend: the clock jumps past Boat's minute during the wait.
      setTimeout(() => setSystemTime(new Date(Date.now() + 70_000)), 300);
      throw new TypeError("fetch failed");
    });
    expireSoon(secrets);
    try {
      await expect(signIn.token()).rejects.toThrow("did not answer");
    } finally {
      setSystemTime();
    }
    expect(refreshes).toBe(1);
    expect(signIn.status().connected).toBe(true);
  });

  test("a refresh token Boat refuses ends the connection", async () => {
    const { secrets, signIn } = await connected(async (url, init) => {
      if (!url.endsWith("/oauth2/token")) return json({ user: { login: "a" } });
      if (form(init).get("grant_type") === "authorization_code") return json(tokens(1));
      return json({ error: "invalid_grant", error_description: "revoked" }, 400);
    });
    expireSoon(secrets);

    await expect(signIn.token()).rejects.toThrow("Connect Boat again");
    expect(signIn.status().connected).toBe(false);
  });
});

describe("Boat API", () => {
  /** A fake Boat API that runs one background command and streams its output, dropping the stream once. */
  function fakeBoat(firstStream?: string) {
    const calls: { method: string; path: string; body: string; authorization: string | null }[] = [];
    let streams = 0;
    let token = "boat_access_1";
    const credentials: Credentials = {
      token: async () => token,
      refresh: async () => {
        token = "boat_access_2";
      },
      secretValues: () => [token],
    };
    const fetch = async (input: string, init: RequestInit) => {
      const url = new URL(input);
      const path = url.pathname.replace(/^\/api\/v1/, "");
      const authorization = new Headers(init.headers).get("authorization");
      calls.push({ method: init.method ?? "GET", path, body: String(init.body ?? ""), authorization });
      if (authorization === "Bearer boat_access_1") return json({ error: { code: "unauthorized" } }, 401);
      if (path === "/sandboxes/sb_1/commands" && init.method === "POST") {
        const { detached } = JSON.parse(String(init.body)) as { detached?: boolean };
        return json(detached ? { processId: 7 } : { stdout: "", stderr: "", exitCode: 0 });
      }
      if (path === "/sandboxes/sb_1/files") return json({ ok: true });
      if (path === "/sandboxes/sb_1/commands/7/stream") {
        streams++;
        if (streams === 1 && firstStream !== undefined) return new Response(firstStream);
        const frames =
          streams === 1
            ? [{ type: "attached", stdoutOffset: 0, stderrOffset: 0 }, { type: "stdout", data: "hel", nextOffset: 3 }, { type: "reconnect", stdoutOffset: 3 }]
            : [{ type: "stdout", data: "hel", nextOffset: 3 }, { type: "stdout", data: "lo", nextOffset: 5 }, { type: "exit", exitCode: 3 }];
        return new Response(frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n");
      }
      return json({}, 404);
    };
    return { calls, provider: boat({ credentials, fetch }) };
  }

  test("a command's secrets and stdin go up as files, never in the command Boat records, and output survives a reconnect", async () => {
    const { calls, provider } = fakeBoat();
    let output = "";
    const result = await provider.exec("sb_1", {
      command: "deploy",
      cwd: "/workspace",
      env: { CI: "1", API_TOKEN: "tok_very_secret" },
      stdin: "stdin_secret",
      timeoutMs: 10_000,
      onChunk: (chunk) => (output += chunk.text),
    });

    expect(result).toEqual({ exitCode: 3, timedOut: false });
    expect(output).toBe("hello");
    const commands = calls.filter((call) => call.path === "/sandboxes/sb_1/commands").map((call) => call.body);
    for (const body of commands) {
      expect(body).not.toContain("tok_very_secret");
      expect(body).not.toContain("stdin_secret");
    }
    expect(commands.at(-1)).toContain("export CI='1'");
    const uploads = calls.filter((call) => call.path === "/sandboxes/sb_1/files").map((call) => Buffer.from(JSON.parse(call.body).content, "base64").toString());
    expect(uploads).toEqual(["export API_TOKEN='tok_very_secret'\n", "stdin_secret"]);
  });

  test("a command with stdin and no secrets uploads only its stdin", async () => {
    const { calls, provider } = fakeBoat();
    await provider.exec("sb_1", { command: "bash -s", cwd: "/workspace", env: { CI: "1" }, stdin: "echo hi", timeoutMs: 10_000, onChunk: () => {} });
    const uploads = calls.filter((call) => call.path === "/sandboxes/sb_1/files").map((call) => JSON.parse(call.body).path as string);
    expect(uploads.map((path) => path.split("/").at(-1))).toEqual(["stdin.0"]);
    const launched = calls.filter((call) => call.path === "/sandboxes/sb_1/commands").at(-1)!.body;
    expect(launched).not.toContain("/env");
  });

  test("a frame cut off when the stream drops is not parsed: the follower reconnects and gets the output again", async () => {
    const { provider } = fakeBoat(`${JSON.stringify({ type: "stdout", data: "hel", nextOffset: 3 })}\n{"type":"stdout","da`);
    let output = "";
    const result = await provider.exec("sb_1", { command: "x", cwd: "/workspace", env: {}, timeoutMs: 10_000, onChunk: (chunk) => (output += chunk.text) });
    expect(result).toEqual({ exitCode: 3, timedOut: false });
    expect(output).toBe("hello");
  });

  test("a refused token is refreshed once and the request sent again with the new one", async () => {
    const { calls, provider } = fakeBoat();
    await provider.files.mkdir("sb_1", "/tmp/x");
    expect(calls.map((call) => call.authorization)).toEqual(["Bearer boat_access_1", "Bearer boat_access_2"]);
  });
});

describe("Boat credentials", () => {
  test("a VM opened while connected uses a key saved after a disconnect, and a replaced key, without reopening", async () => {
    let connected = true;
    const saved: Record<string, string> = {};
    const signIn = { connected: () => connected, token: async () => "boat_access_1", refresh: async () => {}, secretValues: () => ["boat_access_1"] };
    const credentials = boatCredentials({ values: {}, signIn, latest: () => saved });
    expect(await credentials.token()).toBe("boat_access_1");

    connected = false;
    saved.apiKey = "boat_key_1";
    expect(await credentials.token()).toBe("boat_key_1");
    saved.apiKey = "boat_key_2";
    expect(await credentials.token()).toBe("boat_key_2");
    expect(credentials.secretValues()).toContain("boat_key_2");
  });
});

describe("Boat delete", () => {
  test("a connection Boat will not let delete a VM says to connect again", async () => {
    const realFetch = globalThis.fetch;
    const deletes: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      deletes.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return json({ error: { code: "api_key_action_forbidden", message: "Missing sandbox.delete" } }, 403);
    }) as typeof fetch;
    try {
      const signIn = { connected: () => true, token: async () => "boat_access_1", refresh: async () => {}, secretValues: () => ["boat_access_1"] };
      const driver = boatProvider.open({ values: {}, signIn });
      await expect(driver.destroy("bx_made_by_key")).rejects.toThrow("Disconnect Boat in Accounts, connect it again, then delete.");
      expect(deletes).toContain("DELETE /api/v1/sandboxes/bx_made_by_key");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// T3 started on the disk Boat was about to replace. It lost its database and never answered.
describe("Boat's temporary disk", () => {
  /** A fake Boat whose VM has its own disk after `checks` commands asked for it. The swap cuts off the last of those. */
  async function withDriver<T>(checks: number, run: (driver: Driver, log: string[]) => Promise<T>) {
    const realFetch = globalThis.fetch;
    const log: string[] = [];
    let vm = { id: "bx_1", state: "stopped", name: "", createdAt: "2026-12-24T00:00:00Z" };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace("/api/v1/sandboxes", "");
      if (init?.method === "PATCH") vm = { ...vm, name: JSON.parse(String(init.body)).name ?? vm.name };
      if (init?.method === "POST" && path.endsWith("/commands")) {
        const { command } = JSON.parse(String(init.body)) as { command: string };
        if (command.includes("fuse")) {
          log.push("check");
          return json({ stdout: ["own\n", "", "waiting\n"][Math.min(checks--, 2)], stderr: "", exitCode: 0 });
        }
        log.push(command.includes("boat-exact-stop") ? "exact stop" : "command");
        return json({ stdout: "", stderr: "", exitCode: 0 });
      }
      if (init?.method === "POST") vm = { ...vm, state: "ready" };
      return json({ sandbox: vm });
    }) as typeof fetch;
    try {
      return await run(boatProvider.open({ values: { apiKey: "boat_key" } }), log);
    } finally {
      globalThis.fetch = realFetch;
    }
  }
  const input = { key: "k", labels: {}, ports: [], size: boatProvider.sizes[0]! } satisfies CreateVm;

  test("a VM from a snapshot, and one that wakes, is handed over only once it has its own disk", async () => {
    await withDriver(2, async (driver, log) => {
      await driver.create(input, "vmbridge-base-1");
      expect(log).toEqual(["check", "check", "check", "exact stop"]);
    });
    await withDriver(1, async (driver, log) => {
      await driver.create(input);
      log.length = 0;
      await driver.wake({ sandboxId: "bx_1" } as unknown as WakeVm);
      expect(log.slice(0, 2)).toEqual(["check", "check"]);
      expect(log).toContain("exact stop");
    });
  });

  // Run for real, with a stand-in for findmnt. A VM used to be handed over up to a minute late, for the home folder's disk.
  test("the home folder's disk is waited for only when something uses it at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-boat-disk-"));
    const answer = async (create: CreateVm, workspace: string, home: string) => {
      const realFetch = globalThis.fetch;
      let command = "";
      globalThis.fetch = (async (_: string | URL | Request, init?: RequestInit) => {
        const body = init?.method === "POST" ? (JSON.parse(String(init.body)) as { command?: string }) : {};
        if (body.command?.includes("fuse")) command = body.command;
        if (body.command) return json({ stdout: "own\n", stderr: "", exitCode: 0 });
        return json({ sandbox: { id: "bx_1", state: "ready", name: "", createdAt: "2026-12-24T00:00:00Z" } });
      }) as typeof fetch;
      try {
        await boatProvider.open({ values: { apiKey: "boat_key" } }).create(create, "vmbridge-base-1").catch(() => {});
      } finally {
        globalThis.fetch = realFetch;
      }
      writeFileSync(join(dir, "findmnt"), `#!/bin/sh\ncase "$*" in *" /workspace") echo ${workspace} ;; *) echo ${home} ;; esac\n`, { mode: 0o755 });
      writeFileSync(join(dir, "sleep"), "#!/bin/sh\n", { mode: 0o755 });
      return Bun.spawnSync(["sh", "-c", command], { env: { ...process.env, HOME: dir, PATH: `${dir}:${process.env.PATH}` } }).stdout.toString();
    };
    try {
      expect(await answer(input, "ext4", "fuse")).toBe("own\n");
      expect(await answer(input, "fuse", "ext4")).toBe("waiting\n");
      // A snapshot build runs the repository's setup script in the home folder.
      expect(await answer({ ...input, usesHome: true }, "ext4", "fuse")).toBe("waiting\n");
      expect(await answer({ ...input, usesHome: true }, "ext4", "ext4")).toBe("own\n");
      // T3's own OpenCode keeps its database there.
      mkdirSync(join(dir, ".local/share/opencode"), { recursive: true });
      expect(await answer(input, "ext4", "fuse")).toBe("waiting\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a new VM without a snapshot has its own disk from the start, so only its stops are set", async () => {
    await withDriver(0, async (driver, log) => {
      await driver.create(input);
      expect(log).toEqual(["exact stop"]);
    });
  });
});

describe("Boat sleep", () => {
  test("a sleep asks Boat for an exact stop, so a live database is saved whole", async () => {
    const realFetch = globalThis.fetch;
    const calls: { route: string; body: unknown }[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ route: `${init?.method} ${new URL(String(input)).pathname}`, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return json({ operation: { id: "stop_1", status: "pending" } }, 202);
    }) as typeof fetch;
    try {
      const signIn = { connected: () => true, token: async () => "boat_access_1", refresh: async () => {}, secretValues: () => ["boat_access_1"] };
      const driver = boatProvider.open({ values: {}, signIn });
      await driver.sleep({ id: "bx_1" } as Parameters<typeof driver.sleep>[0]);
      expect(calls).toEqual([{ route: "POST /api/v1/sandboxes/bx_1/stop", body: { exact: true } }]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("Boat callback page", () => {
  const callback = (state: string) => relay(new Request(`https://vmbridge.ordinity.com/boat/callback?code=c&state=${encodeURIComponent(state)}`));
  const stateFor = (origin: string) => `${Buffer.from(origin).toString("base64url")}.random`;

  test("asks before handing the code to the address in state, and never forwards it on its own", async () => {
    const response = callback(stateFor("https://attacker.example"));
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    const html = await response.text();
    expect(html).toContain("https://attacker.example");
    expect(html).toContain('href="https://attacker.example/admin/api/providers/boat/callback?code=c&amp;state=');
  });

  test("refuses a state that is not an http(s) origin", async () => {
    for (const origin of ["javascript:alert(1)", "https://a.example/path", "https://user@a.example", "<script>"]) {
      expect(callback(stateFor(origin)).status).toBe(400);
    }
  });
});

describe("Boat connect callback", () => {
  test("a connect that works clears an earlier failed one, and a link opened again flags nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-boat-connect-"));
    const keys = dashboardKey(dir);
    await keys.set("boat connect test password");
    keys.close();
    const realFetch = globalThis.fetch;
    const tokenAnswers = [json({ error: "invalid_grant" }, 400), json(tokens(1))];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "boat.dev") return realFetch(input, init);
      if (url.pathname.endsWith("/oauth2/token")) return tokenAnswers.shift()!;
      if (url.pathname.endsWith("/me")) return json({ user: { login: "someone" } });
      // Boat is then connected but not added, so no base snapshot build starts in the background.
      return json({ error: { code: "unauthorized", message: "Not in this test." } }, 401);
    }) as typeof fetch;
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const bridge = await start({ dir, host: "127.0.0.1", port: 0 });
    try {
      const base = `http://127.0.0.1:${bridge.port}`;
      const login = await fetch(`${base}/admin/api/login`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ key: "boat connect test password" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const connect = async () => {
        const response = await fetch(`${base}/admin/api/providers/boat/connect`, {
          method: "POST",
          headers: { cookie, origin: base, "content-type": "application/json" },
          body: JSON.stringify({ back: "/dashboard?view=accounts" }),
        });
        return new URL(((await response.json()) as { url: string }).url).searchParams.get("state")!;
      };
      const callback = async (state: string) => {
        const response = await fetch(`${base}/admin/api/providers/boat/callback?code=c&state=${encodeURIComponent(state)}`, { redirect: "manual" });
        return new URL(response.headers.get("location")!, base).searchParams.get("boat");
      };
      // What flags Boat as needing attention (Traffic.problems), narrowed to connecting.
      const failedConnects = () => {
        const db = openDatabase(databasePath(dir));
        const rows = db.all<{ reason: string }>("SELECT reason FROM errors WHERE operation = 'connect Boat' AND resolved = 0").map((row) => row.reason);
        db.close();
        return rows;
      };

      expect(await callback(await connect())).toBe("refused");
      expect(failedConnects()).toEqual(["Boat did not accept the sign-in. Connect again."]);

      const state = await connect();
      expect(await callback(state)).toBe("not-added");
      expect(failedConnects()).toEqual([]);

      // The same link again, as when the callback page is opened twice.
      expect(await callback(state)).toBe("invalid");
      expect(failedConnects()).toEqual([]);
    } finally {
      await bridge.stop();
      globalThis.fetch = realFetch;
      quiet.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
