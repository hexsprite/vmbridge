import { EventEmitter } from "node:events";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clients } from "../src/auth/clients.ts";
import { openSocket } from "../src/bun/socket.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { CodexGateway, codexSocketPath } from "../src/gateway/codex.ts";
import { T3Gateway } from "../src/gateway/http.ts";
import type { Hub } from "../src/gateway/hub.ts";
import { issueSession, sessionSeconds } from "../src/gateway/opencode-auth.ts";
import type { Rpc } from "../src/gateway/rpc.ts";
import type { Box } from "../src/providers/index.ts";
import { Store } from "../src/store.ts";
import { Traffic } from "../src/traffic.ts";
import { codexBusy, codexFolders, codexPort, startCodex, stopCodex } from "../src/vm/codex.ts";
import type { Viewer } from "../src/gateway/relay.ts";
import { testEncryption } from "./key.ts";

const projectPassword = "project-pass-1";

/** Codex on the VM: it answers each frame with the same frame. */
const vm = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null, { status: 400 })),
  websocket: { maxPayloadLength: 32 * 1024 * 1024, message: (socket, frame) => void socket.send(frame) },
});
afterAll(() => vm.stop(true));

/** VM Bridge with one project on one VM, which has a worktree made for Codex and one made for OpenCode. */
function setup({ awake = true } = {}) {
  const db = openDatabase(":memory:");
  const store = new Store(db, testEncryption);
  db.run("INSERT INTO clients (id, name, token_hash, created_at, expires_at) VALUES ('mac', 'Mac', 'hash', 0, 1)");
  store.insertVm({ id: "vm1", provider: "boxd", name: "vm1", size: "4x8", state: "ready", createdAt: 0 });
  for (const id of ["p1", "p2"]) {
    store.insertProject({ id, url: `https://github.com/acme/${id}.git`, branch: null, title: id, createdAt: 0 });
    store.addProjectVm(id, "vm1");
  }
  store.setOpenCodePassword("p1", projectPassword);
  store.setOpenCodePassword("p2", "other-pass");
  store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", agent: "codex", name: "ab12cd34", branch: "codex/ab12cd34", base: "main" });
  store.addOpenCodeWorktree({ projectId: "p1", vmId: "vm1", agent: "opencode", name: "ef56ab78", branch: "opencode/ef56ab78", base: "main" });
  const calls = { opened: 0, wakes: 0, starts: 0, touched: 0 };
  let up = awake;
  /** What ends when the app a wake is for leaves. */
  const askers: (AbortSignal | undefined)[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    leaveMs: 5,
    machineReady: () => up,
    machine: async (_id: string, _detail: undefined, signal?: AbortSignal) => void (calls.wakes++, askers.push(signal), (up = true)),
    codex: async () => void calls.starts++,
    codexSocket: async () => (calls.opened++, openSocket(new URL(`ws://127.0.0.1:${vm.port}/`), {}, 5_000)),
    touch: () => void calls.touched++,
  }) as unknown as Fleet;
  const traffic = new Traffic();
  const paired = new Set(["mac"]);
  return { gateway: new CodexGateway(store, fleet, traffic, { valid: (id) => paired.has(id) }), paired, store, fleet, traffic, calls, askers };
}

const session = (project = "p1", worktree: { vmId: string; name: string } | null = { vmId: "vm1", name: "ab12cd34" }, password = projectPassword) =>
  issueSession(password, project, worktree, "mac");

/** Asks for the socket as a terminal does. `takes` is what the terminal's connection says of each frame it is sent. */
function open(gateway: CodexGateway, password: string | null, takes: () => number = () => 1) {
  const received: string[] = [];
  const closed = Promise.withResolvers<[code?: number, reason?: string]>();
  let viewer: Viewer | undefined;
  const headers: Record<string, string> = password === null ? {} : { authorization: `Bearer ${password}` };
  const response = gateway.fetch(new Request(`http://bridge.test${codexSocketPath}`, { headers }), (_request, opened) => {
    viewer = opened;
    opened.opened({
      send: (data) => (received.push(typeof data === "string" ? data : new TextDecoder().decode(data)), takes()),
      close: (code, reason) => closed.resolve([code, reason]),
    });
    return undefined;
  });
  const until = async (count: number) => {
    for (let i = 0; i < 400 && received.length < count; i++) await Bun.sleep(5);
    return received;
  };
  return { response, received, until, closed: closed.promise, send: (frame: string) => viewer!.received(frame), leave: () => viewer!.closed() };
}

describe("Codex gateway", () => {
  test("a session opens only the Codex worktree it was made for, and nothing else reaches the VM", async () => {
    const { gateway, store, calls } = setup();
    const refused = [
      null,
      "wrong",
      projectPassword,
      session("p1", null),
      session("p2", { vmId: "vm1", name: "ab12cd34" }, "other-pass"),
      session("p1", { vmId: "vm1", name: "ab12cd34" }, "other-pass"),
      session("p1", { vmId: "vm1", name: "ef56ab78" }),
      session("p1", { vmId: "vm2", name: "ab12cd34" }),
      session("p1", { vmId: "vm1", name: "99999999" }),
      `${session().slice(0, -2)}xx`,
    ];
    expect(refused.map((password) => open(gateway, password).response?.status)).toEqual(refused.map(() => 401));
    const { now } = Date;
    const issued = session();
    try {
      Date.now = () => now() + (sessionSeconds + 60) * 1000;
      expect(open(gateway, issued).response?.status).toBe(401);
    } finally {
      Date.now = now;
    }
    store.removeOpenCodeWorktree("p1", "ab12cd34");
    expect(open(gateway, issued).response?.status).toBe(401);
    expect(calls).toEqual({ opened: 0, wakes: 0, starts: 0, touched: 0 });
  });

  test("a removed device's session opens nothing, and its open connection ends", async () => {
    const { gateway, paired, traffic, calls } = setup();
    const { closed, send, until } = open(gateway, session());
    send("1");
    await until(1);
    gateway.checkDevices();
    send("2");
    expect(await until(2)).toEqual(["1", "2"]);
    paired.delete("mac");
    // As when the dashboard removes one.
    const clients = { valid: (id: string) => paired.has(id) } as unknown as Clients;
    const devices = new T3Gateway({ traffic } as unknown as Hub, {} as Rpc, clients, undefined, gateway);
    devices.disconnect("mac");
    devices.close();
    expect(await closed).toEqual([1008, "Device removed"]);
    const { opened } = calls;
    const unnamed = issueSession(projectPassword, "p1", { vmId: "vm1", name: "ab12cd34" }, null);
    expect([session(), unnamed].map((password) => open(gateway, password).response?.status)).toEqual([401, 401]);
    expect(calls.opened).toBe(opened);
  });

  test("passes frames on as they are and in order, those sent before the VM answers too", async () => {
    const { gateway, calls } = setup();
    const { response, send, until } = open(gateway, session());
    expect(response).toBeUndefined();
    const frames = ['{"id":1,  "method":"initialize"}', `{"id":2,"text":"${"é".repeat(4 * 1024 * 1024)}"}`, '{"id":3}'];
    send(frames[0]!);
    await until(1);
    for (const frame of frames.slice(1)) send(frame);
    expect((await until(3)).map((frame, i) => frame === frames[i])).toEqual([true, true, true]);
    expect(calls).toMatchObject({ opened: 1, wakes: 0, starts: 0 });
  });

  test("shows on the map as traffic of the device that launched it and of its VM, with nothing of what was said", async () => {
    const { gateway, traffic } = setup();
    const { password } = gateway.address({ projectId: "p1", vmId: "vm1", name: "ab12cd34", directory: "/workspace/p1", settings: {}, clientId: "mac" });
    const { send, until } = open(gateway, password);
    expect(traffic.recent).toEqual([]);
    send('{"id":1,"method":"turn/start"}');
    send('{"id":2}');
    await until(2);
    expect(traffic.recent).toEqual([{ id: 1, at: expect.any(Number), kind: "rpc", operation: "Codex session", clientId: "mac", vmId: "vm1", status: "ok" }]);
  });

  test("does not show as traffic of a VM that never answered", async () => {
    const { gateway, traffic, fleet } = setup();
    fleet.codexSocket = () => Promise.reject(new Error("Codex did not answer."));
    fleet.codex = () => Promise.reject(new Error("Codex did not start."));
    const { send, closed } = open(gateway, session());
    send("first");
    expect(await closed).toEqual([1011, "Unavailable"]);
    expect(traffic.recent).toEqual([]);
  });

  test("wakes a sleeping VM and starts Codex, while what the app sent waits", async () => {
    const { gateway, calls, askers } = setup({ awake: false });
    const { send, until, leave } = open(gateway, session());
    send("first");
    expect(await until(1)).toEqual(["first"]);
    expect(calls).toMatchObject({ opened: 1, wakes: 1, starts: 1 });
    // Once the app is gone and does not come back, nobody needs the VM.
    leave();
    expect(askers[0]?.aborted).toBe(false);
    await Bun.sleep(20);
    expect(askers[0]?.aborted).toBe(true);
  });

  test("notes a prompt for `resume` and as use of the VM, but not what the app does by itself", async () => {
    const { gateway, store, calls } = setup();
    const { send, until } = open(gateway, session());
    await until(0);
    send(JSON.stringify({ id: 1, method: "account/rateLimits/read" }));
    send(JSON.stringify({ id: 2, method: "turn/start", params: { threadId: "title", input: [{ type: "text", text: "Name this" }], outputSchema: { type: "object" } } }));
    await until(2);
    const noted = () => store.openCodeWorktrees("p1").find((row) => row.name === "ab12cd34");
    const { touched } = calls;
    expect(noted()).toMatchObject({ sessionId: null, lastPrompt: null });
    // It would be an option of the app that opens it again.
    send(JSON.stringify({ id: 3, method: "turn/start", params: { threadId: "--config=x", input: [{ type: "text", text: "Hello" }] } }));
    await until(3);
    expect(noted()).toMatchObject({ sessionId: null, lastPrompt: null });
    send(JSON.stringify({ id: 4, method: "turn/start", params: { threadId: "01996a3e-7c1f-7d52-9b1e-3f6d2c8a4b10", input: [{ type: "image" }, { type: "text", text: "Fix the login" }] } }));
    await until(4);
    expect(noted()).toMatchObject({ sessionId: "01996a3e-7c1f-7d52-9b1e-3f6d2c8a4b10", lastPrompt: "Fix the login" });
    expect(calls.touched).toBe(touched + 1);
  });

  test("ends when the VM goes to sleep, the project's access is revoked, or the app is too slow for a frame", async () => {
    const { gateway, store, fleet } = setup();
    const asleep = open(gateway, session());
    fleet.emit("offline", "vm2");
    fleet.emit("offline", "vm1");
    expect(await asleep.closed).toEqual([1001, "The VM went to sleep"]);
    const revoked = open(gateway, session());
    store.emit("openCodeRevoked", "p2");
    store.emit("openCodeRevoked", "p1");
    expect(await revoked.closed).toEqual([1001, "Project access changed"]);
    const slow = open(gateway, session(), () => 0);
    slow.send("x");
    expect(await slow.closed).toEqual([1013, "Too slow"]);
  });
});

/**
 * Stands in for `codex app-server`: the options VM Bridge uses, `/readyz`, the token, and threads whose states are in
 * `threads.json`. Without `modern`, it is a Codex from before the server could ask for a token.
 */
const fakeCodex = `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const [, , command, ...args] = process.argv;
const dir = process.env.CODEX_HOME;
if (args.includes("--help")) { console.log(existsSync(dir + "/modern") ? "--listen --ws-token-file" : "--listen"); process.exit(0); }
const token = readFileSync(args[args.indexOf("--ws-token-file") + 1], "utf8");
writeFileSync(dir + "/starts", (existsSync(dir + "/starts") ? readFileSync(dir + "/starts", "utf8") : "") + process.umask().toString(8) + " " + args.join(" ") + "\\n");
Bun.serve({
  hostname: "127.0.0.1",
  port: Number(new URL(args[args.indexOf("--listen") + 1]).port),
  fetch(request, server) {
    if (new URL(request.url).pathname === "/readyz") return new Response("ok");
    if (request.headers.get("authorization") !== "Bearer " + token) return new Response(null, { status: 401 });
    server.upgrade(request);
  },
  websocket: {
    message(socket, frame) {
      const { id, method, params } = JSON.parse(frame);
      const threads = JSON.parse(readFileSync(dir + "/threads.json", "utf8"));
      if (method === "thread/loaded/list") socket.send(JSON.stringify({ id, result: { data: Object.keys(threads) } }));
      else if (method === "thread/read") {
        const [type, ...activeFlags] = threads[params.threadId].split(" ");
        const thread = { id: params.threadId, cwd: "/work/" + params.threadId, status: type === "active" ? { type, activeFlags } : { type } };
        socket.send(JSON.stringify(type === "error" ? { id, error: { code: 1, message: "no" } } : { id, result: { thread } }));
      } else if (id !== undefined) socket.send(JSON.stringify({ id, result: {} }));
    },
  },
});
`;

describe("Codex's server on the VM", () => {
  let dir: string;
  let port: number;
  let box: Box;
  let outputs: string[];
  const codexHome = () => join(dir, ".vmbridge/codex");
  const starts = () => (existsSync(join(codexHome(), "starts")) ? readFileSync(join(codexHome(), "starts"), "utf8").trim().split("\n") : []);
  const threads = (states: Record<string, string>) => writeFileSync(join(codexHome(), "threads.json"), JSON.stringify(states));
  const program = (name: string, text: string) => {
    writeFileSync(join(dir, "bin", name), text);
    chmodSync(join(dir, "bin", name), 0o755);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vmb-codex-"));
    const free = Bun.serve({ port: 0, fetch: () => new Response() });
    port = free.port!;
    free.stop(true);
    outputs = [];
    for (const folder of ["bin", ".vmbridge/codex"]) mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, ".vmbridge/env"), `export CODEX_HOME=${codexHome()}\n`);
    writeFileSync(join(codexHome(), "modern"), "");
    threads({});
    program("codex", fakeCodex);
    // macOS has no setsid of its own.
    program("setsid", '#!/usr/bin/perl\nuse POSIX; fork and exit if getpgrp() == $$; POSIX::setsid(); exec @ARGV or die;\n');
    program("npm", `#!/bin/bash\necho "$*" > ${dir}/npm\ntouch ${codexHome()}/modern\n`);
    // The VM's /workspace is the temporary folder, and the server's port a free one.
    const local = (text: string) => text.replaceAll("/workspace", dir).replaceAll(String(codexPort), String(port));
    box = {
      run: async (command: string, { stdin = "" }: { stdin?: string } = {}) => {
        const child = Bun.spawn(["bash", "-c", local(command)], { stdin: Buffer.from(local(stdin)), env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        outputs.push(stdout + stderr);
        return { ok: exitCode === 0, exitCode, stdout, stderr, output: stdout + stderr };
      },
    } as unknown as Box;
  });
  afterEach(async () => {
    await stopCodex(box);
    rmSync(dir, { recursive: true, force: true });
  });

  test("starts once, takes the password from a file, and starts again when the password changed", async () => {
    await startCodex(box, "secret-one");
    await startCodex(box, "secret-one");
    expect(starts()).toHaveLength(1);
    // What agents write gets the usual modes, and no password is in the arguments or the output.
    expect(starts()[0]).toStartWith("22 ");
    await startCodex(box, "secret-two");
    expect(starts()).toHaveLength(2);
    expect(starts().join() + outputs.join()).not.toContain("secret-");
    expect(await codexBusy(box)).toBe(false);
    expect(existsSync(join(dir, "npm"))).toBe(false);
  }, 20_000);

  test("updates a Codex whose server cannot ask for a password, before starting it", async () => {
    rmSync(join(codexHome(), "modern"));
    await startCodex(box, "secret");
    expect(readFileSync(join(dir, "npm"), "utf8")).toContain("@openai/codex@latest");
    expect(starts()).toHaveLength(1);
  }, 20_000);

  test("is busy while any thread has a turn or it cannot say, and not when idle, stopped or never started", async () => {
    expect(await codexBusy(box)).toBe(false);
    await startCodex(box, "secret");
    const answers: [Record<string, string>, boolean][] = [
      [{}, false],
      [{ a: "idle", b: "notLoaded", c: "systemError" }, false],
      [{ a: "idle", b: "active" }, true],
      [{ a: "error" }, true],
    ];
    for (const [states, busy] of answers) {
      threads(states);
      expect([states, await codexBusy(box)]).toEqual([states, busy]);
    }
    // It answers with another password: the check gets no further, so it cannot say.
    writeFileSync(join(dir, ".vmbridge/codex-server/token"), "other");
    expect(await codexBusy(box)).toBe(true);
    await stopCodex(box);
    expect(await codexBusy(box)).toBe(false);
  }, 20_000);

  test("says which folders it works in, but not those where it waits for the user", async () => {
    expect(await codexFolders(box)).toEqual(new Set());
    await startCodex(box, "secret");
    expect(await codexFolders(box)).toEqual(new Set());
    threads({ a: "active", b: "idle", c: "active waitingOnApproval", d: "active waitingOnUserInput", e: "active" });
    expect(await codexFolders(box)).toEqual(new Set(["/work/a", "/work/e"]));
    threads({ a: "active", b: "error" });
    await expect(codexFolders(box)).rejects.toThrow("did not say");
  }, 20_000);

  test("stopping leaves alone what took its process ID after the VM slept", async () => {
    await startCodex(box, "secret");
    await stopCodex(box);
    const other = Bun.spawn(["sleep", "30"], { detached: true });
    writeFileSync(join(dir, ".vmbridge/codex-server/server.pid"), String(other.pid));
    await stopCodex(box);
    expect(other.exitCode).toBeNull();
    expect(other.killed).toBe(false);
    other.kill();
  }, 20_000);
});
