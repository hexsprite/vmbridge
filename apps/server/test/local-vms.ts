import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { ExecInput, ExecResult, Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import type { Box, Driver } from "../src/providers/index.ts";
import { sdkDriver } from "../src/providers/sdk.ts";
import { localT3, type LocalSocket } from "./local-t3.ts";
import { programFiles } from "./vm-program.ts";

/** Folders a VM has to itself. Here, each VM's are moved into its own folder. */
const vmFolders = ["/workspace", "/tmp/.sandbox-sdk"];

/**
 * A provider whose VMs are folders under `dir`. What a VM is told to run runs on this computer, through the real sandbox
 * SDK, with the VM's folders moved into its own. Setup and T3 are played: nothing is installed, and nothing on this
 * computer is stopped or restarted. `github` maps a repository's address to a local one, as VM Bridge clones only
 * public ones.
 */
export function localVms(dir: string, github: Record<string, string> = {}) {
  const vms = new Map<string, SandboxInfo>();
  /** What the provider was asked to do, such as "sleep vm1". */
  const events: string[] = [];
  /** Process groups running now. */
  const running = new Map<number, { id: string; command: string }>();
  /** What each VM's T3 lists as its threads. */
  const threads = new Map<string, object[]>();
  const faults = { wake: null as Error | null, wakeMs: 0, destroy: null as Error | null, /** T3 answers nobody. */ t3: false, /** Output comes all at once at the end, as from boxd on Workers. */ atOnce: false, /** Runs before each file write. */ write: async () => {} };
  let made = 0;

  const home = (id: string) => join(dir, id);
  /** A path the VM answered is moved already. */
  const local = (id: string, text: string) => vmFolders.reduce((moved, folder) => moved.replaceAll(home(id) + folder, folder).replaceAll(folder, home(id) + folder), text);
  const save = (path: string, text: string | Uint8Array) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const known = (id: string) => {
    const vm = vms.get(id);
    if (!vm) throw new SandboxError("No such VM.", { code: "not_found", provider: "local", sandboxId: id });
    return vm;
  };

  const native = localT3(home);
  const t3 = Bun.serve<LocalSocket>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      const vm = request.headers.get("x-vm") ?? "";
      if (path === "/api/auth/websocket-ticket/rpc") return faults.t3 ? new Response(null, { status: 500 }) : Response.json({ ticket: "ticket" });
      if (path === "/.well-known/t3/environment") return Response.json({});
      if (path === "/api/orchestration/shell") return Response.json({ threads: threads.get(vm) ?? [], archivedThreads: [], projects: [] });
      if (path === "/api/projects") return Response.json({ projects: [] });
      if (path === "/api/projects/mutate") return Response.json({});
      if (path === "/ws" && server.upgrade(request, { data: { vm } })) return undefined;
      const answer = await native.fetch(request, server, vm);
      return answer === null ? new Response(null, { status: 404 }) : answer;
    },
    websocket: {
      perMessageDeflate: true,
      open: native.opened,
      drain: native.drained,
      close: native.closed,
      message(socket, raw) {
        if ("tcp" in socket.data) return void socket.data.tcp.write(raw);
        const { _tag, id, tag, payload } = JSON.parse(String(raw)) as { _tag: string; id: string; tag: string; payload: Record<string, unknown> };
        if (_tag !== "Request" || native.request(socket, id, tag, payload)) return;
        if (tag === "orchestration.subscribeShell") {
          const snapshot = { threads: threads.get(socket.data.vm) ?? [], archivedThreads: [], projects: [], snapshotSequence: 1 };
          socket.send(JSON.stringify({ _tag: "Chunk", requestId: id, values: [{ kind: "snapshot", snapshot }] }));
        }
        const config = { environment: { orchestrationProtocolVersion: 2, environmentId: socket.data.vm }, providers: [], settings: {} };
        const value = tag === "server.getConfig" ? config : null;
        if (!/subscribe/i.test(tag)) socket.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } }));
      },
    },
  });

  /** Answers what sets a VM up or starts and stops its servers. Null for anything else, which really runs. */
  function played(id: string, { command, stdin = "" }: ExecInput): string | null {
    const base = `${home(id)}/workspace/.vmbridge`;
    if (stdin.includes("setup.sh")) {
      for (const [path, text] of Object.entries(programFiles(stdin))) save(local(id, path), local(id, text));
      const env = `${base}/env`;
      const rewrites = Object.entries(github).map(([url, path], at) => `export GIT_CONFIG_KEY_${at}='url.${path}.insteadOf' GIT_CONFIG_VALUE_${at}='${url}'\n`);
      const text = readFileSync(env, "utf8");
      writeFileSync(env, `${text}export GIT_CONFIG_COUNT=${rewrites.length}\n${rewrites.join("")}`);
      const fingerprint = /^VMBRIDGE_CREDENTIALS=(.*)$/m.exec(text)?.[1] ?? "";
      const version = /setup\.sh '([^']+)'/.exec(stdin)?.[1] ?? "";
      save(`${base}/t3/credentials`, fingerprint);
      save(`${base}/t3/version`, version);
      return [`t3 ${btoa(JSON.stringify({ orchestrationProtocolVersion: 2 }))}`, `started ${fingerprint}`, `version ${version}`].join("\n");
    }
    if (command.includes("well-known")) return `t3 ${btoa(JSON.stringify({ orchestrationProtocolVersion: 2 }))}`;
    const session = /auth session issue .* > (\S+?t3-session-[\w-]+)/.exec(command)?.[1];
    if (session) {
      save(local(id, session), "token");
      return "";
    }
    if (command.includes("/api/session/active")) return "down";
    return /pkill|start-t3\.sh|opencode\/server/.test(command + stdin) ? "" : null;
  }

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    known(id);
    const answer = played(id, input);
    if (answer !== null) {
      if (answer) input.onChunk({ stream: "stdout", text: answer });
      return { exitCode: 0, timedOut: false };
    }
    if (input.signal?.aborted) return { exitCode: null, timedOut: true };
    // Files a program writes are base64, so their paths are moved in there too.
    const stdin = input.stdin?.replace(
      /(<<'VMBRIDGE_FILE'\n)([A-Za-z0-9+/=\n]*)(VMBRIDGE_FILE)/g,
      (_, start: string, data: string, end: string) => `${start}${Buffer.from(local(id, Buffer.from(data, "base64").toString())).toString("base64")}\n${end}`,
    );
    // Its own process group, all of which goes when it is stopped, as every provider does.
    const child = Bun.spawn(["sh", "-c", local(id, input.command)], {
      cwd: local(id, input.cwd),
      env: { PATH: process.env.PATH ?? "", HOME: home(id), ...input.env },
      stdin: stdin === undefined ? "ignore" : new Blob([local(id, stdin)]),
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    running.set(child.pid, { id, command: input.command });
    let stopped = false;
    const stop = () => {
      stopped = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    };
    const timer = setTimeout(stop, input.timeoutMs);
    input.signal?.addEventListener("abort", stop, { once: true });
    const read = async (stream: "stdout" | "stderr") => {
      const decoder = new TextDecoder();
      if (faults.atOnce) return input.onChunk({ stream, text: await child[stream].text() });
      for await (const bytes of child[stream]) input.onChunk({ stream, text: decoder.decode(bytes, { stream: true }) });
    };
    await Promise.all([read("stdout"), read("stderr"), child.exited]);
    clearTimeout(timer);
    running.delete(child.pid);
    return { exitCode: stopped ? null : child.exitCode, timedOut: stopped };
  }

  const missing = () => new SandboxError("No such file.", { code: "file_not_found", provider: "local" });
  const provider: Provider = {
    name: "local",
    keyMode: "exact",
    capabilities: new Set(["pause"] as const),
    async create({ key, labels }) {
      const id = `machine${++made}`;
      for (const folder of vmFolders) mkdirSync(home(id) + folder, { recursive: true });
      const vm: SandboxInfo = { id, key, labels, state: "running", createdAt: Date.now() };
      vms.set(id, vm);
      events.push(`create ${id}`);
      return vm;
    },
    find: async (key) => [...vms.values()].find((vm) => vm.key === key),
    connect: async (id) => known(id),
    list: async () => [...vms.values()],
    async destroy(id) {
      events.push(`destroy ${id}`);
      if (faults.destroy) throw faults.destroy;
      vms.delete(id);
      for (const [pid, entry] of running) if (entry.id === id) process.kill(-pid, "SIGKILL");
      rmSync(home(id), { recursive: true, force: true });
    },
    exec,
    files: {
      writeCreatesParents: true,
      async read(id, path) {
        const file = local(id, path);
        if (!existsSync(file)) throw missing();
        return readFileSync(file);
      },
      async write(id, path, data) {
        await faults.write();
        save(local(id, path), data);
      },
      list: async () => [],
      async stat(id, path) {
        const file = local(id, path);
        if (!existsSync(file)) throw missing();
        const { size, mtimeMs } = statSync(file);
        return { path, type: "file", size, modifiedAt: mtimeMs };
      },
      remove: async (id, path) => rmSync(local(id, path), { recursive: true, force: true }),
      mkdir: async (id, path) => void mkdirSync(local(id, path), { recursive: true }),
    },
    previewUrl: async (id) => ({ url: `http://127.0.0.1:${t3.port}`, headers: { "x-vm": id } }),
    native: () => null,
    async pause(id) {
      events.push(`sleep ${id}`);
      known(id).state = "paused";
    },
    async resume(id) {
      events.push(`wake ${id}`);
      await Bun.sleep(faults.wakeMs);
      if (faults.wake) throw faults.wake;
      known(id).state = "running";
    },
  };

  /** Starting and stopping T3 is played: here, the SDK would find this computer's own processes by name. */
  const played3 = (box: Box): Box =>
    Object.assign(Object.create(box) as Box, {
      start: async () => ({}),
      process: () => ({ restart: async () => {}, stop: async () => {} }),
    });
  const base = sdkDriver({ id: "boxd", provider, sleep: "pause" });
  const driver: Driver = {
    ...base,
    create: async (input, from) => played3(await base.create(input, from)),
    connect: async (id) => played3(await base.connect(id)),
    wake: async (vm) => played3(await base.wake(vm)),
    keepAlive: async (box) => void events.push(`keep alive ${box.id}`),
  };

  return { driver, events, vms, running, threads, servers: native.servers, terminals: native.terminals, forgetMemory: native.forget, faults, home, stop: () => (native.stop(), t3.stop(true)) };
}
