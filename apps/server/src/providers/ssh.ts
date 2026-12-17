import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import type { ExecInput, ExecResult, FileInfo, Provider } from "@opencoredev/sandbox-sdk/provider";
import { sleep } from "../runtime.ts";

/**
 * SSH to machines VM Bridge has no command API for (Vast.ai, AWS), through the `ssh` command on the computer VM Bridge
 * runs on. Their ports are reachable at best as plain HTTP on a public address, which would carry T3's and OpenCode's
 * credentials in the clear. So commands and files go over SSH, and every port VM Bridge uses over an SSH tunnel to
 * 127.0.0.1 here. Nothing on the machine needs to be open but SSH.
 */

export interface SshTarget {
  host: string;
  port: number;
  /** Default: root. */
  user?: string;
}

export interface RunOptions {
  stdin?: Uint8Array;
  signal?: AbortSignal;
  /** Ends the local `ssh` after this long. The command itself is timed in the instance (see `commandLine`). */
  timeoutMs?: number;
  onStdout?(bytes: Uint8Array): void;
  onStderr?(bytes: Uint8Array): void;
}

export interface RunResult {
  /** Null when the local `ssh` was ended: aborted or out of time. */
  exitCode: number | null;
  stdout: Uint8Array;
  stderr: string;
}

/** How the provider reaches an instance. Tests use one that runs commands on this computer. */
export interface Transport {
  /** Runs `command` in the instance's login shell. Exit code 255 is SSH's own failure, such as an instance unreachable. */
  run(id: string, command: string, options?: RunOptions): Promise<RunResult>;
  /** A port on 127.0.0.1 that reaches `port` in the instance. It stays the same, reconnecting as needed, until `close(id)`. */
  forward(id: string, port: number): Promise<number>;
  reverse?(id: string, remote: number, local: number): Promise<() => void>;
  /** Ends the instance's tunnels, as when it sleeps or is deleted. */
  close(id: string): void;
}

/** SSH's exit code for its own failures, as opposed to the command's. */
export const sshFailed = 255;

/** VM Bridge's folder, as `dataDir` in index.ts, which this module cannot import: Workers bundle the providers. */
const vmbridgeHome = () => process.env.VMBRIDGE_HOME || join(homedir(), ".vmbridge");

/** Where VM Bridge keeps a provider's SSH key, its machines' host keys and SSH's shared connections, such as `vast`. */
export const sshDir = (provider: string) => join(vmbridgeHome(), provider);

/** Why VM Bridge cannot use SSH here for `label`'s machines, or null when it can. */
export function sshProblem(label: string) {
  if (typeof Bun === "undefined") return `${label} needs VM Bridge running on a computer, not on Cloudflare: it reaches VMs over SSH.`;
  if (!Bun.which("ssh") || !Bun.which("ssh-keygen")) return `${label} needs the ssh command, which this computer does not have. Install OpenSSH.`;
  return null;
}

/** VM Bridge's own SSH key in `dir`, made on first use. Returns the public key. */
export async function sshKey(dir: string) {
  const path = join(dir, "id_ed25519");
  if (!(await Bun.file(`${path}.pub`).exists())) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const made = Bun.spawn(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "vmbridge", "-f", path], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    if ((await made.exited) !== 0) throw new Error(`Could not make an SSH key: ${(await new Response(made.stderr).text()).trim()}`);
  }
  return { path, publicKey: (await Bun.file(`${path}.pub`).text()).trim() };
}

/** A free port on 127.0.0.1 for a tunnel, found by listening on port 0. */
function freePort() {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  return port;
}

/** Whether something listens on `port` here: the tunnel's `ssh` once it is connected. */
const listening = (port: number) =>
  Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {}, open: (socket) => void socket.end() } }).then(
    () => true,
    () => false,
  );

async function drain(stream: ReadableStream<Uint8Array>, onChunk?: (bytes: Uint8Array) => void) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
    onChunk?.(chunk);
  }
  return Buffer.concat(chunks);
}

/** Tunnel `ssh` processes, ended when VM Bridge exits so none hold a port after it. */
const tunnels = new Set<{ kill(): void }>();
let exitHook = false;

/**
 * Commands share one SSH connection per instance (OpenSSH's ControlMaster), so each one after the first starts in
 * milliseconds rather than a handshake. Tunnels each keep their own connection and restart when it drops, on the same
 * local port. Host keys are kept per instance: a host's public address and port can later belong to another instance.
 */
export function sshTransport(target: (id: string) => Promise<SshTarget>, key: () => Promise<{ path: string }>, dir: string): Transport {
  const open = new Map<string, Map<number, { local: number; ready: Promise<void>; stop(): void }>>();
  // A socket path can be at most 104 bytes on macOS (108 on Linux), and ssh makes the shared connection's socket at
  // the path with %C as 40 characters, plus a 17 character suffix while it sets it up. A longer data folder would make
  // every command fail, so there each command opens its own connection instead.
  const control = join(dir, "c", "%C");
  const multiplex =
    Buffer.byteLength(control) - "%C".length + 40 + 17 < 104
      ? ["-o", "ControlMaster=auto", "-o", `ControlPath=${control}`, "-o", "ControlPersist=120"]
      : ["-o", "ControlMaster=no", "-o", "ControlPath=none"];

  async function args(id: string, extra: string[]) {
    const [{ host, port, user = "root" }, { path }] = await Promise.all([target(id), key()]);
    mkdirSync(join(dir, "hosts"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "c"), { recursive: true, mode: 0o700 });
    return [
      "ssh",
      "-i",
      path,
      "-p",
      String(port),
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      `UserKnownHostsFile=${join(dir, "hosts", id)}`,
      "-o",
      "ConnectTimeout=20",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=4",
      "-o",
      "LogLevel=ERROR",
      ...extra,
      `${user}@${host}`,
    ];
  }

  async function run(id: string, command: string, options: RunOptions = {}): Promise<RunResult> {
    if (options.signal?.aborted) return { exitCode: null, stdout: new Uint8Array(), stderr: "" };
    const commandArgs = await args(id, multiplex);
    if (options.signal?.aborted) return { exitCode: null, stdout: new Uint8Array(), stderr: "" };
    const child = Bun.spawn([...commandArgs, command], {
      stdin: options.stdin ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let ended = false;
    const end = () => {
      ended = true;
      child.kill();
    };
    options.signal?.addEventListener("abort", end, { once: true });
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(end, options.timeoutMs);
    try {
      if (options.stdin && child.stdin) {
        child.stdin.write(options.stdin);
        await child.stdin.end();
      }
      const [stdout, stderr, exitCode] = await Promise.all([drain(child.stdout, options.onStdout), drain(child.stderr, options.onStderr), child.exited]);
      return { exitCode: ended ? null : exitCode, stdout, stderr: stderr.toString() };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", end);
    }
  }

  function tunnel(id: string, remote: number, destination?: number) {
    const local = destination ?? freePort();
    let stopped = false;
    let child: ReturnType<typeof Bun.spawn> | undefined;
    const handle = { kill: () => child?.kill() };
    tunnels.add(handle);
    if (!exitHook) {
      exitHook = true;
      process.once("exit", () => {
        for (const entry of tunnels) entry.kill();
      });
    }
    let resolveReady = () => {};
    const ready = new Promise<void>((resolve) => (resolveReady = resolve));
    void (async () => {
      let wait = 1_000;
      while (!stopped) {
        const started = Date.now();
        try {
          const flags = ["-o", "ExitOnForwardFailure=yes", "-o", "ControlMaster=no", "-o", "ControlPath=none"];
          const command = destination
            ? [...(await args(id, [...flags, "-R", `127.0.0.1:${remote}:127.0.0.1:${local}`])), "printf ready; cat >/dev/null"]
            : await args(id, [...flags, "-N", "-L", `127.0.0.1:${local}:127.0.0.1:${remote}`]);
          if (stopped) break;
          if (destination) {
            // SSH starts the command only after the remote listener was bound. Never probe a port
            // someone else could own, or send a pairing code to a failed forward.
            const ssh = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
            child = ssh;
            const chunk = await ssh.stdout.getReader().read();
            if (!chunk.done && chunk.value.length) resolveReady();
          } else {
            child = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
            // Ready once `ssh` listens, which it does only after it has connected and signed in.
            void (async () => {
              const until = Date.now() + 60_000;
              while (!stopped && Date.now() < until && child?.exitCode === null) {
                if (await listening(local)) return resolveReady();
                await sleep(200);
              }
            })();
          }
          await child.exited;
        } catch {
          // The instance's address could not be read. Try again below.
        }
        if (stopped) break;
        // A tunnel that held for a while starts over quickly. One that keeps failing waits longer, up to 15 s.
        wait = Date.now() - started > 30_000 ? 1_000 : Math.min(wait * 2, 15_000);
        await sleep(wait);
      }
    })();
    return {
      local,
      ready,
      stop() {
        stopped = true;
        child?.kill();
        tunnels.delete(handle);
        resolveReady();
      },
    };
  }

  return {
    run,

    async reverse(id, remote, local) {
      let entries = open.get(id);
      if (!entries) open.set(id, (entries = new Map()));
      entries.get(-remote)?.stop();
      const entry = tunnel(id, remote, local);
      entries.set(-remote, entry);
      const stop = () => {
        entry.stop();
        if (entries.get(-remote) === entry) entries.delete(-remote);
      };
      if (!(await Promise.race([entry.ready.then(() => true), sleep(25_000).then(() => false)])) || open.get(id)?.get(-remote) !== entry) {
        stop();
        throw new Error("Could not open the private peer port.");
      }
      return stop;
    },

    async forward(id, port) {
      let forId = open.get(id);
      if (!forId) open.set(id, (forId = new Map()));
      let entry = forId.get(port);
      if (!entry) forId.set(port, (entry = tunnel(id, port)));
      // A caller waits only for the first connection. Its URL keeps working across later reconnects.
      await Promise.race([entry.ready, sleep(60_000)]);
      return entry.local;
    },

    close(id) {
      for (const entry of open.get(id)?.values() ?? []) entry.stop();
      open.delete(id);
    },
  };
}

/** Forgets an instance's host key once it is deleted. */
export function forgetHost(id: string, dir: string) {
  rmSync(join(dir, "hosts", id), { force: true });
}

export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** ssh's own last line on a failed connection, as ": reason", with any IPv4 address left out. */
export function sshReason(stderr: string) {
  const line = stderr.trim().split("\n").at(-1)?.trim().replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "the host");
  return line ? `: ${line}` : "";
}

/**
 * The command line for an SDK exec: in its folder, with its variables, ended by `timeout` in the instance when it runs
 * too long. Its stdin is SSH's. The tag names it, so an abort can end it and its children.
 */
export function commandLine(input: Pick<ExecInput, "command" | "cwd" | "env" | "timeoutMs">, tag: string) {
  const exports = Object.entries(input.env).map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new SandboxError(`Invalid environment variable name: ${name}`, { code: "invalid_argument" });
    return `export ${name}=${quote(value)}\n`;
  });
  // A missing cwd fails the command (exit 2), not the call.
  const script = `# ${tag}\ncd -- ${quote(input.cwd)} || exit 2\n${exports.join("")}exec sh -c ${quote(input.command)}`;
  const seconds = (input.timeoutMs / 1000).toFixed(3);
  return `if command -v timeout >/dev/null 2>&1; then exec timeout -k 2 ${seconds}s sh -c ${quote(script)}; else exec sh -c ${quote(script)}; fi`;
}

const notFoundExit = 44;

export interface SshSandboxOptions {
  transport: Transport;
  /** Makes the provider's errors, such as `new SandboxError(message, { code, provider: "vast", sandboxId })`. */
  fail(message: string, code: ErrorCode, sandboxId?: string): SandboxError;
  /** The machine as errors name it, such as "the Vast.ai instance". */
  machine: string;
}

/**
 * The sandbox-sdk operations every SSH provider shares: commands, files and port previews, all over `transport`.
 * `raw` runs a short command of the provider's own and returns its stdout, failing on any error with the last line
 * it printed to stderr, where scripts such as AWS's boot script say what to fix.
 */
export function sshSandbox({ transport, fail, machine }: SshSandboxOptions) {
  const unreachable = (id: string, stderr: string) => fail(`Could not reach ${machine} over SSH${sshReason(stderr)}`, "unavailable", id);

  async function raw(id: string, command: string, stdin?: Uint8Array) {
    const result = await transport.run(id, command, { stdin, timeoutMs: 120_000 });
    if (result.exitCode === sshFailed) throw unreachable(id, result.stderr);
    const said = result.stderr.trim().split("\n").at(-1)?.trim();
    if (result.exitCode !== 0) throw fail(`Guest operation failed${said ? `: ${said}` : ""}`, "provider", id);
    return result.stdout;
  }

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    if (input.signal?.aborted) return { exitCode: null, timedOut: true };
    const tag = `vmbridge-exec-${crypto.randomUUID()}`;
    const stdout = new TextDecoder();
    const stderr = new TextDecoder();
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      // `[v]` keeps the pattern from matching the kill itself, and `timeout` leads the command's process group.
      const pattern = quote(`[v]${tag.slice(1)}`);
      void transport.run(id, `for p in $(pgrep -f ${pattern}); do kill -9 -"$p" 2>/dev/null; kill -9 "$p" 2>/dev/null; done; true`, { timeoutMs: 30_000 }).catch(() => {});
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    const started = Date.now();
    try {
      const result = await transport.run(id, commandLine(input, tag), {
        stdin: input.stdin === undefined ? undefined : new TextEncoder().encode(input.stdin),
        signal: input.signal,
        // The instance's `timeout` ends it first. This only covers SSH hanging.
        timeoutMs: input.timeoutMs + 30_000,
        onStdout: (bytes) => input.onChunk({ stream: "stdout", text: stdout.decode(bytes, { stream: true }) }),
        onStderr: (bytes) => input.onChunk({ stream: "stderr", text: stderr.decode(bytes, { stream: true }) }),
      });
      if (aborted || result.exitCode === null) return { exitCode: null, timedOut: true };
      if (result.exitCode === sshFailed) throw unreachable(id, result.stderr);
      // 124 is `timeout`'s own exit code, 137 its kill after the grace period.
      const timedOut = (result.exitCode === 124 || result.exitCode === 137) && Date.now() - started >= input.timeoutMs;
      return { exitCode: timedOut ? null : result.exitCode, timedOut };
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Runs a file command that exits `notFoundExit` when the path does not exist. */
  async function fileCommand(id: string, command: string, stdin?: Uint8Array) {
    const result = await transport.run(id, command, { stdin, timeoutMs: 10 * 60_000 });
    if (result.exitCode === notFoundExit) throw fail("File does not exist", "file_not_found", id);
    if (result.exitCode === sshFailed) throw unreachable(id, result.stderr);
    if (result.exitCode !== 0) throw fail("Guest operation failed", "provider", id);
    return result.stdout;
  }
  const exists = (path: string) => `[ -e ${quote(path)} ] || [ -L ${quote(path)} ] || exit ${notFoundExit}`;

  const files: Provider["files"] = {
    writeCreatesParents: true,
    writeSupportsMode: true,
    read: (id, path) => fileCommand(id, `${exists(path)}; exec cat -- ${quote(path)}`),
    write: async (id, path, data, writeOptions) => {
      const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) || "/" : ".";
      const mode = writeOptions?.mode === undefined ? "" : ` && chmod ${writeOptions.mode.toString(8)} -- ${quote(path)}`;
      await fileCommand(id, `mkdir -p -- ${quote(dir)} && cat > ${quote(path)}${mode}`, data);
    },
    stat: async (id, path) => {
      const out = new TextDecoder().decode(await fileCommand(id, `${exists(path)}; stat -c '%F|%s|%Y' -- ${quote(path)}`)).trim();
      const [type = "", size = "0", modified = "0"] = out.split("|");
      return {
        path,
        type: type === "directory" ? "directory" : type === "symbolic link" ? "symlink" : "file",
        size: Number(size),
        modifiedAt: Number(modified) * 1000,
      };
    },
    list: async (id, path) => {
      const out = new TextDecoder().decode(
        await fileCommand(id, `${exists(path)}; find ${quote(path)} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\0'`),
      );
      const base = path.replace(/\/+$/, "");
      return out
        .split("\0")
        .filter(Boolean)
        .map((line): FileInfo => {
          const [type = "f", size = "0", modified = "0", ...name] = line.split("\t");
          return {
            path: `${base}/${name.join("\t")}`,
            type: type === "d" ? "directory" : type === "l" ? "symlink" : "file",
            size: Number(size),
            modifiedAt: Math.round(Number(modified) * 1000),
          };
        });
    },
    mkdir: async (id, path) => void (await raw(id, `mkdir -p -- ${quote(path)}`)),
    remove: async (id, path, { recursive }) => void (await fileCommand(id, `${exists(path)}; rm -f${recursive ? "r" : ""} -- ${quote(path)}`)),
  };

  // A tunnel from this computer: nothing in the machine is open to the internet, so the URL needs no credential.
  const previewUrl: Provider["previewUrl"] = async (id, port) => ({ url: `http://127.0.0.1:${await transport.forward(id, port)}` });

  return { raw, exec, files, previewUrl, unreachable };
}
