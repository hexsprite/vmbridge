import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { MachineFileNotFoundError, NotFoundError, type Machine } from "@boxd-sh/sdk/web";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { CreateInput, Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import { beadNative } from "../src/providers/bead-native.ts";
import { boxdWeb, type BoxdWebClient } from "../src/providers/boxd-web.ts";
import { sshSandbox, type RunOptions, type Transport } from "../src/providers/ssh.ts";
import { sshMachineDriver } from "../src/providers/ssh-machine.ts";
import { conformanceChecks, vitestExpect } from "./conformance.ts";
import { connectFrame, fakeProvider, restoreProviders, type Call } from "./provider-fakes.ts";

const root = mkdtempSync(join(tmpdir(), "vmbridge-conformance-"));
afterAll(() => {
  restoreProviders();
  rmSync(root, { recursive: true, force: true });
});

/**
 * A VM that is a folder of this computer. Its commands really run here, with the VM's own folders moved into that one,
 * so nothing outside it is touched: a developer's own /workspace above all.
 */
class LocalVm {
  readonly dir: string;

  constructor(readonly id: string) {
    this.dir = join(root, id);
    for (const path of ["workspace", "tmp", "var/lib/sandbox-sdk"]) mkdirSync(join(this.dir, path), { recursive: true });
  }

  /** Text or a path as in the VM, with its folders as they are here. */
  readonly inside = (text: string) => text.replace(/(?<![\w./-])\/(?=(?:workspace|tmp|var\/lib\/sandbox-sdk)\b)/g, `${this.dir}/`);
  /** The same for bytes, and back again. Latin-1 keeps every byte as it is. */
  readonly insideBytes = (data: Uint8Array) => Buffer.from(this.inside(Buffer.from(data).toString("latin1")), "latin1");
  readonly outsideBytes = (data: Uint8Array) => Buffer.from(Buffer.from(data).toString("latin1").replaceAll(this.dir, ""), "latin1");

  /** Runs a command line as the VM's `sh`, which is dash on Debian and Ubuntu. */
  async run(command: string, { stdin, onStdout, onStderr }: RunOptions = {}) {
    const child = Bun.spawn([Bun.which("dash") ?? "sh", "-c", this.inside(command)], {
      cwd: this.dir,
      stdin: stdin ? this.insideBytes(stdin) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const read = async (stream: ReadableStream<Uint8Array>, on?: (bytes: Uint8Array) => void) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) {
        const bytes = this.outsideBytes(chunk);
        chunks.push(bytes);
        on?.(bytes);
      }
      return Buffer.concat(chunks);
    };
    const [stdout, stderr, exitCode] = await Promise.all([read(child.stdout, onStdout), read(child.stderr, onStderr), child.exited]);
    return { exitCode, stdout, stderr: stderr.toString() };
  }

  destroy() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** The commands, files and previews AWS and Vast.ai share, with a shell here in place of SSH. */
function sshProvider(): Provider {
  const vms = new Map<string, { vm: LocalVm; info: SandboxInfo }>();
  const fail = (message: string, code: SandboxError["code"], sandboxId?: string) => new SandboxError(message, { code, provider: "ssh", sandboxId });
  const get = (id: string) => {
    const found = vms.get(id);
    if (!found) throw fail("There is no such VM.", "not_found", id);
    return found;
  };
  const transport: Transport = {
    run: (id, command, options) => get(id).vm.run(command, options),
    forward: async (_id, port) => port,
    close: () => {},
  };
  const { exec, files, previewUrl } = sshSandbox({ transport, fail, machine: "the VM" });
  const list = async (labels: Record<string, string>) =>
    [...vms.values()].map(({ info }) => info).filter((info) => Object.entries(labels).every(([name, value]) => info.labels[name] === value));
  return {
    name: "ssh",
    keyMode: "exact",
    capabilities: new Set<never>(),
    async create(input: CreateInput) {
      const vm = new LocalVm(`vm-${crypto.randomUUID()}`);
      const info: SandboxInfo = { id: vm.id, key: input.key, labels: input.labels, state: "running", createdAt: Date.now() };
      vms.set(vm.id, { vm, info });
      return info;
    },
    find: async (key) => (await list({})).find((info) => info.key === key),
    connect: async (id) => get(id).info,
    list,
    async destroy(id) {
      vms.get(id)?.vm.destroy();
      vms.delete(id);
    },
    exec,
    files,
    previewUrl,
    native: (id) => ({ id }),
  };
}

/** The user's own machines, each a folder here. Their claims and clean-up run as they would there. */
function ownMachines(): Provider {
  const machines = new Map(Array.from({ length: 8 }, (_, index) => [`user@machine-${index}:22`, new LocalVm(`machine-${index}`)]));
  const transport: Transport = {
    run: (address, command, options) => machines.get(address)!.run(command, options),
    forward: async (_address, port) => port,
    close: () => {},
  };
  const provider = sshMachineDriver({ machines: [...machines.keys()], transport }).sdk!;
  return {
    ...provider,
    // No port is asked for, as one can be in use on this computer, which a machine is refused for.
    create: (input) => provider.create({ ...input, key: input.key ?? crypto.randomUUID(), ports: [] }),
    // The checks want each VM's disk empty. This driver leaves what is outside its folder to the next VM, as it should.
    async destroy(id) {
      await provider.destroy(id);
      const address = id.slice(0, id.indexOf("#"));
      machines.get(address)!.destroy();
      machines.set(address, new LocalVm(`machine-${crypto.randomUUID()}`));
    },
  };
}

/** boxd over gRPC-web, with boxd's client replaced by folders and a shell here. */
function boxdProvider() {
  const machines = new Map<string, { vm: LocalVm; machine: Pick<Machine, "id" | "name" | "status" | "createdAt"> }>();
  const get = (id: string) => {
    const found = machines.get(id);
    if (!found) throw new NotFoundError(`machine ${id} not found`, 5);
    return found;
  };
  const unused = () => Promise.reject(new Error("The checks do not hibernate or snapshot."));
  const client: BoxdWebClient = {
    machines: {
      async create({ name = "" }) {
        const vm = new LocalVm(`vm-${crypto.randomUUID()}`);
        const machine = { id: vm.id, name, status: "running" as const, createdAt: new Date() };
        machines.set(vm.id, { vm, machine });
        return machine;
      },
      get: async (id) => get(id).machine,
      list: async () => [...machines.values()].map(({ machine }) => machine),
      async delete(id) {
        get(id).vm.destroy();
        machines.delete(id);
      },
      waitUntilReady: async (id) => get(id).machine,
      async exec(id, { command }) {
        const { exitCode, stdout, stderr } = await get(id).vm.run(command);
        return { exitCode, stdout: stdout.toString(), stderr };
      },
      hibernate: unused,
      wake: unused,
      setBotProtection: async () => {},
      files: {
        async upload(id, path, data) {
          const { vm } = get(id);
          if (!existsSync(dirname(vm.inside(path)))) throw new MachineFileNotFoundError("open: no such file or directory", 5, path);
          writeFileSync(vm.inside(path), vm.insideBytes(data));
          return data.length;
        },
        async download(id, path) {
          const { vm } = get(id);
          if (!existsSync(vm.inside(path))) throw new MachineFileNotFoundError("open: no such file or directory", 5, path);
          return vm.outsideBytes(readFileSync(vm.inside(path)));
        },
      },
      proxies: {
        list: async (id) => [{ domain: `${get(id).machine.name}.boxd.test`, isDefault: true }],
        setPort: async () => {},
      },
    },
    snapshots: { create: unused, get: unused, delete: unused },
  };
  return boxdWeb(client, { apiKey: "bxd_test_secret" });
}

/** bead, whose VMs' daemon is replaced by folders and a shell here. Its API is the fake the driver tests use. */
function beadProvider() {
  const { account } = fakeProvider("bead");
  const vms = new Map<string, LocalVm>();
  const running = new Map<number, Bun.Subprocess<"pipe" | "ignore", "pipe", "pipe">>();
  const failure = (status: number, code: string) => Response.json({ code, message: code }, { status });

  function start(vm: LocalVm, { process: { cmd, args, envs, cwd }, stdin }: { process: { cmd: string; args: string[]; envs?: Record<string, string>; cwd?: string }; stdin?: boolean }) {
    const child = Bun.spawn([cmd, ...args.map(vm.inside)], {
      cwd: vm.inside(cwd ?? "/workspace"),
      env: { ...process.env, ...envs },
      stdin: stdin ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    running.set(child.pid, child);
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: Record<string, unknown>) => controller.enqueue(connectFrame({ event }));
        send({ start: { pid: child.pid } });
        const pump = async (name: "stdout" | "stderr") => {
          for await (const chunk of child[name]) send({ data: { [name]: vm.outsideBytes(chunk).toString("base64") } });
        };
        const [exitCode] = await Promise.all([child.exited, pump("stdout"), pump("stderr")]);
        running.delete(child.pid);
        send({ end: { exitCode, exited: true, status: `exit status ${exitCode}` } });
        controller.enqueue(connectFrame({}, 2));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "application/connect+json" } });
  }

  account.guest = async (id, { method, url, body, request }: Call) => {
    let vm = vms.get(id);
    if (!vm) vms.set(id, (vm = new LocalVm(id)));
    const reply = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
    const entry = (path: string) => {
      const stat = lstatSync(vm.inside(path));
      const type = stat.isDirectory() ? "DIRECTORY" : stat.isSymbolicLink() ? "SYMLINK" : "FILE";
      return { name: basename(path), path, type: `FILE_TYPE_${type}`, size: String(stat.size), mode: stat.mode & 0o777, modifiedTime: stat.mtime.toISOString() };
    };
    if (url.pathname === "/files") {
      const path = url.searchParams.get("path") ?? "";
      if (method === "GET") return existsSync(vm.inside(path)) ? new Response(vm.outsideBytes(readFileSync(vm.inside(path)))) : failure(404, "not_found");
      const file = (await request.formData()).get("file") as File;
      mkdirSync(dirname(vm.inside(path)), { recursive: true });
      writeFileSync(vm.inside(path), vm.insideBytes(await file.bytes()));
      return reply([{ name: basename(path), path, type: "file" }]);
    }
    // A command's request is one frame of a stream, after five bytes of flag and length.
    if (url.pathname === "/process.Process/Start") return start(vm, JSON.parse(Buffer.from(await request.bytes()).subarray(5).toString()));
    if (url.pathname.startsWith("/process.Process/")) {
      const stdin = running.get((body.process as { pid: number }).pid)?.stdin;
      if (!stdin) return failure(404, "not_found");
      if (url.pathname.endsWith("/CloseStdin")) await stdin.end();
      else stdin.write(vm.insideBytes(Buffer.from((body.input as { stdin: string }).stdin, "base64")));
      return reply({});
    }
    const path = String(body.path);
    if (url.pathname.endsWith("/MakeDir")) {
      if (existsSync(vm.inside(path))) return failure(409, "already_exists");
      mkdirSync(vm.inside(path), { recursive: true });
      return reply({ entry: entry(path) });
    }
    if (!lstatSync(vm.inside(path), { throwIfNoEntry: false })) return failure(404, "not_found");
    if (url.pathname.endsWith("/Stat")) return reply({ entry: entry(path) });
    if (url.pathname.endsWith("/ListDir")) return reply({ entries: readdirSync(vm.inside(path)).map((name) => entry(join(path, name))) });
    if (url.pathname.endsWith("/Remove")) {
      rmSync(vm.inside(path), { recursive: true });
      return reply({});
    }
    throw new Error(`The fake bead VM has no ${url.pathname}.`);
  };
  return beadNative(() => account.key);
}

// The drivers need what every VM has: a Linux with GNU timeout, git and Python.
const canRun = process.platform === "linux" && ["timeout", "pgrep", "setsid", "git", "python3"].every((tool) => Bun.which(tool));
const drivers = { "SSH, as AWS and Vast.ai use it": sshProvider(), "boxd over gRPC-web": boxdProvider(), bead: beadProvider() };
const checksOn = (provider: Provider) =>
  // `live` only means that this is not one of the SDK's two built-in fakes.
  conformanceChecks(() => provider, { live: true, timeoutMs: 30_000, unsupported: { httpProbe: "the port may be in use on this computer" } });
const suites = Object.entries(drivers).map(([name, provider]) => ({ name, checks: checksOn(provider) }));

test("a check that waits for a failure does not hold up the drivers beside it", async () => {
  const order: string[] = [];
  const failing = Bun.sleep(5).then(() => {
    order.push("failed");
    throw new SandboxError("Gone.", { code: "not_found" });
  });
  const check = vitestExpect(failing).rejects.toMatchObject({ code: "not_found" });
  order.push("waiting");
  await check;
  expect(order).toEqual(["waiting", "failed"]);

  const worked = async () => await vitestExpect(Promise.resolve()).rejects.toMatchObject({});
  expect(await worked().catch((error: Error) => error.message)).toBe("It worked, but should have failed.");
});

describe.skipIf(!canRun)(`the sandbox SDK's checks on ${Object.keys(drivers).join("; ")}`, () => {
  // One check at a time for each driver, and the drivers side by side, as the checks mostly wait.
  for (const [index, { name, timeoutMs }] of suites[0]!.checks.entries()) {
    const run = async (suite: (typeof suites)[number]) => {
      try {
        await suite.checks[index]!.run();
      } catch (error) {
        throw new Error(`${suite.name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    };
    test(name, async () => void (await Promise.all(suites.map(run))), 2 * timeoutMs);
  }
});

// After the others rather than beside them: with more commands at once, Bun now and then loses the end of one's output.
describe.skipIf(!canRun)("the sandbox SDK's checks on your own machines over SSH", () => {
  for (const { name, timeoutMs, run } of checksOn(ownMachines())) test(name, async () => void (await run()), 2 * timeoutMs);
});
