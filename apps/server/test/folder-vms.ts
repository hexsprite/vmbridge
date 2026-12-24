import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { ProviderId } from "@vmbridge/contracts";
import type { Box, Driver } from "../src/providers/index.ts";
import { opencodePort } from "../src/vm/opencode.ts";
import { t3Port } from "../src/vm/runtime.ts";

/** A port nothing listens on now. */
export function freePort() {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port!;
}

/** What VM Bridge's setup leaves on a VM, with the stand-in T3 in place of what it downloads (setup.test.ts runs the real one). */
const setup = `#!/bin/bash
set -euo pipefail
cd /workspace/.vmbridge
mkdir -p gh-config codex claude opencode/cli/bin npm/bin npm/lib/node_modules/t3
cp "$(command -v fake-t3)" npm/bin/t3
printf '{"version":"%s"}' "$1" > npm/lib/node_modules/t3/package.json
printf %s "$2" > setup-stamp
`;

/** What a VM has to itself. Here each VM's are inside its own folder. */
const ownFolders = /(?<![\w./-])\/(workspace|tmp\/\.vmbridge)/g;

/**
 * A VM that is a folder on this computer: what it is told to run really runs, in Bash, with the VM's folders and ports
 * moved to its own. Nothing outside `home` may be reached, so a program naming a VM's folder any other way fails.
 */
export function folderBox(id: string, home: string, options: { port?: number; bin?: string; cpu?: string } = {}) {
  const port = options.port ?? freePort();
  const opencode = freePort();
  mkdirSync(join(home, "workspace/.vmbridge"), { recursive: true });
  mkdirSync(join(home, "tmp"), { recursive: true });
  mkdirSync(join(home, "home"), { recursive: true });
  if (!existsSync(join(home, "workspace/.vmbridge/env"))) writeFileSync(join(home, "workspace/.vmbridge/env"), "");

  const local = (text: string) =>
    text
      .replace(ownFolders, `${home}/$1`)
      .replaceAll(`127.0.0.1:${t3Port}`, `127.0.0.1:${port}`)
      .replaceAll(`--port ${t3Port}`, `--port ${port}`)
      .replaceAll(`"port":${t3Port}`, `"port":${port}`)
      // Only the whole number: a move's random token can have the same digits in it.
      .replace(new RegExp(`\\b${opencodePort}\\b`, "g"), String(opencode));
  // Files go up as base64 in a program, out of reach of the line above.
  const program = (text: string) =>
    local(text).replace(/(put '([^']+)' <<'VMBRIDGE_FILE'\n)([A-Za-z0-9+/=\n]*)(VMBRIDGE_FILE)/g, (_, start: string, path: string, data: string, end: string) => {
      const file = local(options.bin && path.endsWith("/setup.sh") ? setup : Buffer.from(data, "base64").toString());
      return `${start}${Buffer.from(file).toString("base64")}\n${end}`;
    });
  // Only what a new machine would have: no agent sign-ins or VM Bridge variables of this computer. With `bin`, not its tools either.
  const env = { PATH: options.bin ? `${options.bin}:/usr/bin:/bin` : (process.env.PATH ?? ""), HOME: join(home, "home"), GIT_CONFIG_NOSYSTEM: "1", FAKE_CPU: options.cpu ?? "x86_64" };

  const execute = async (command: string, { stdin = "", timeoutMs = 60_000, signal }: RunOptions = {}) => {
    const text = [local(command), program(stdin)] as const;
    // This computer may be a VM Bridge VM itself, whose T3 and agents no program here may ever reach.
    const files = [...text[1].matchAll(/<<'VMBRIDGE_FILE'\n([A-Za-z0-9+/=\n]*)VMBRIDGE_FILE/g)].map(([, data]) => Buffer.from(data!, "base64").toString());
    for (const part of [...text, ...files]) {
      if (part.match(ownFolders) || new RegExp(`\\b${t3Port}\\b`).test(part)) throw new Error("A program names a folder or port outside the VM.");
    }
    const child = Bun.spawn(["bash", "-c", text[0]], { cwd: join(home, "workspace"), env, stdin: Buffer.from(text[1]), stdout: "pipe", stderr: "pipe", signal, timeout: timeoutMs });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { ok: exitCode === 0, exitCode, stdout, stderr, output: stdout + stderr };
  };
  /** Output comes all at once at the end, as from some providers. */
  const run = (command: string, runOptions?: RunOptions) => {
    const result = execute(command, runOptions);
    return Object.assign(result, {
      async *[Symbol.asyncIterator]() {
        const { stdout } = await result;
        if (stdout) yield { stream: "stdout", text: stdout };
      },
    });
  };

  /** Background programs by name, each its own process group. */
  const programs = new Map<string, { command: string; child: Bun.Subprocess }>();
  const signalAll = (signal: NodeJS.Signals) => {
    for (const { child } of programs.values()) {
      try {
        process.kill(-child.pid, signal);
      } catch {}
    }
  };
  const start = async (command: string, { name }: { name: string }) => {
    if (programs.get(name)?.child.exitCode === null) throw new Error(`${name} is already running`);
    const child = Bun.spawn(["setsid", "bash", "-c", local(command)], { cwd: join(home, "workspace"), env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    programs.set(name, { command, child });
    for (let tries = 0; tries < 400 && child.exitCode === null; tries++) {
      if (await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`).then((response) => response.ok, () => false)) return;
      await Bun.sleep(25);
    }
    throw new Error(`${name} did not start.`);
  };
  const stop = async (name: string) => {
    const running = programs.get(name);
    if (!running) return;
    try {
      process.kill(-running.child.pid, "SIGTERM");
    } catch {}
    await running.child.exited;
  };
  const box = {
    id,
    provider: "folder",
    run,
    start,
    process: (name: string) => ({
      stop: () => stop(name),
      restart: async () => {
        await stop(name);
        await start(programs.get(name)?.command ?? "", { name });
      },
    }),
    preview: async () => ({ url: `http://127.0.0.1:${port}` }),
    files: {
      read: async (path: string) => readFileSync(local(path), "utf8"),
      write: async (written: Record<string, string>) => {
        for (const [path, text] of Object.entries(written)) {
          mkdirSync(dirname(local(path)), { recursive: true });
          writeFileSync(local(path), text);
        }
      },
    },
  };
  return { box: box as unknown as Box, home, port, env, signalAll, path: (path: string) => join(home, path) };
}

interface RunOptions {
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** The commands a machine comes with, beside the system's own. */
function machineTools(dir: string) {
  const save = (name: string, line: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${line}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  mkdirSync(dir, { recursive: true });
  save("uname", 'if [ "$1" = -m ]; then echo "$FAKE_CPU"; else exec /usr/bin/uname "$@"; fi');
  // The binary itself: a version manager's shim may need more of the environment than these VMs have.
  save("node", `exec ${Bun.spawnSync(["node", "-p", "process.execPath"]).stdout.toString().trim()} "$@"`);
  save("fake-t3", `exec ${process.execPath} ${join(import.meta.dir, "fake-t3.ts")} "$@"`);
  return dir;
}

export interface Machine extends ReturnType<typeof folderBox> {
  id: string;
  key: string;
  provider: ProviderId;
  state: "running" | "paused" | "stopped";
  /** All it reaches, when it was made with such a limit. */
  hosts?: string[];
}

/** What a provider or a machine is asked to do: such as "daytona create", or a program's text on "boxd run". */
export type Asked = { what: string; text: string };

/**
 * Providers whose machines are folders under `dir`, each asleep in its own way: boxd pauses programs, Daytona ends them,
 * and Railway keeps only a checkpoint. They outlive a VM Bridge: each one gets its own way to reach them (`connect`).
 */
export function folderProviders(dir: string) {
  const bin = machineTools(join(dir, "bin"));
  const machines = new Map<string, Machine>();
  const checkpoints = new Map<string, Machine>();
  const cpus: Partial<Record<ProviderId, string>> = {};
  /** What happened, such as "boxd sleep m1". */
  const events: string[] = [];
  const lives: { dead: boolean }[] = [];
  let made = 0;

  /** The providers as one VM Bridge reaches them. `before` can fail any call. Once `dead`, that VM Bridge gets no answer to any. */
  function connect() {
    const life = { dead: false, before: async (_asked: Asked): Promise<void> => {} };
    lives.push(life);
    const never = () => new Promise<never>(() => {});
    const call = async <T>(asked: Asked, action: () => Promise<T>): Promise<T> => {
      if (life.dead) return never();
      await life.before(asked);
      if (life.dead) return never();
      const value = await action();
      return life.dead ? never() : value;
    };
    const find = (id: string) => {
      const machine = machines.get(id);
      if (!machine) throw new SandboxError("No such machine.", { code: "not_found", provider: "folder", sandboxId: id });
      return machine;
    };
    const reach = (machine: Machine): Box => {
      const { box, provider } = machine;
      const up = () => {
        if (machine.state !== "running") throw new Error(`${machine.id} is not running.`);
      };
      const handle = {
        id: machine.id,
        provider: "folder",
        run(command: string, options: RunOptions = {}) {
          let inner: ReturnType<Box["run"]> | undefined;
          const result = call({ what: `${provider} run`, text: `${command}\n${options.stdin ?? ""}` }, async () => {
            up();
            // Git follows a worktree's link by its full path, which on another VM leads nowhere. Here it would lead to the first VM's folder.
            const others = options.stdin?.includes("worktree repair") ? [...machines.values()].filter((other) => other !== machine) : [];
            for (const { home } of others) renameSync(home, `${home}.away`);
            try {
              return await (inner = box.run(command, options));
            } finally {
              for (const { home } of others) renameSync(`${home}.away`, home);
            }
          });
          return Object.assign(result, {
            async *[Symbol.asyncIterator]() {
              await result;
              if (inner) yield* inner;
            },
          });
        },
        start: (command: string, options: { name: string }) => call({ what: `${provider} start`, text: command }, async () => (up(), box.start(command, options))),
        process: (name: string) => ({
          stop: () => call({ what: `${provider} stop`, text: name }, async () => (up(), box.process(name).stop())),
          restart: () => call({ what: `${provider} restart`, text: name }, async () => (up(), box.process(name).restart())),
        }),
        preview: (port: number) => call({ what: `${provider} preview`, text: "" }, async () => box.preview(port)),
        files: {
          read: (path: string) => call({ what: `${provider} read`, text: path }, async () => (up(), box.files.read(path))),
          write: (files: Record<string, string>) => call({ what: `${provider} write`, text: "" }, async () => (up(), box.files.write(files))),
        },
      };
      return handle as unknown as Box;
    };
    const driver = (provider: ProviderId): Driver => {
      const act = <T>(what: string, action: () => Promise<T>) => call({ what: `${provider} ${what}`, text: "" }, action);
      const add = (key: string, home: string) => {
        const id = `m${++made}`;
        const machine: Machine = { ...folderBox(id, home, { bin, cpu: cpus[provider] }), id, key, provider, state: "running" };
        machines.set(id, machine);
        return machine;
      };
      return {
        id: provider,
        verify: async () => {},
        options: async () => [],
        create: ({ key, hosts }) =>
          act("create", async () => {
            const machine = add(key, join(dir, key));
            machine.hosts = hosts;
            events.push(`${provider} create ${machine.id}`);
            return reach(machine);
          }),
        reachableHosts: (id) => act("reachable hosts", async () => find(id).hosts ?? null),
        connect: (id) => act("connect", async () => reach(find(id))),
        list: async ({ vmbridge }) =>
          act("list", async () =>
            [...machines.values()].filter((machine) => machine.provider === provider).map(({ id, key, state }) => ({ id, key, labels: { vmbridge: vmbridge! }, state, createdAt: 0 })),
          ),
        states: async () => act("states", async () => new Map([...machines.values()].filter((machine) => machine.provider === provider).map(({ id, state }) => [id, state]))),
        sleep: (box) =>
          act("sleep", async () => {
            const machine = find(box.id);
            events.push(`${provider} sleep ${machine.id}`);
            if (provider === "boxd") {
              machine.signalAll("SIGSTOP");
              machine.state = "paused";
              return {};
            }
            machine.signalAll("SIGKILL");
            machine.state = "stopped";
            if (provider !== "railway") return {};
            machines.delete(machine.id);
            checkpoints.set(`checkpoint-${machine.id}`, machine);
            return { checkpoint: `checkpoint-${machine.id}` };
          }),
        wake: ({ sandboxId, checkpoint, key }) =>
          act("wake", async () => {
            const kept = checkpoint ? checkpoints.get(checkpoint) : undefined;
            const machine = kept ? add(key, kept.home) : find(sandboxId);
            events.push(`${provider} wake ${machine.id}`);
            if (machine.state === "paused") machine.signalAll("SIGCONT");
            machine.state = "running";
            return reach(machine);
          }),
        keepAlive: async () => {},
        destroy: (id) =>
          act("destroy", async () => {
            const machine = machines.get(id);
            events.push(`${provider} destroy ${id}`);
            machine?.signalAll("SIGKILL");
            // What was started another way ends with its machine too, such as the program that copies files.
            if (machine) Bun.spawnSync(["pkill", "-KILL", "-f", `${machine.home}/`]);
            machines.delete(id);
          }),
        deleteCheckpoint: (id) => act("delete checkpoint", async () => void checkpoints.delete(id)),
      };
    };
    return { life, driver };
  }

  const stop = () => {
    // Or a VM Bridge still running after its test would reconnect, and make its folders again.
    for (const life of lives) life.dead = true;
    for (const machine of machines.values()) machine.signalAll("SIGKILL");
    Bun.spawnSync(["pkill", "-KILL", "-f", `${dir}/`]);
  };
  return { machines, checkpoints, cpus, events, connect, stop };
}
