import {
  AuthenticationError, CommandExitError, FileNotFoundError, InvalidArgumentError,
  NotEnoughSpaceError, RateLimitError, Sandbox as BeadSandbox, SandboxError as BeadError,
  SandboxNotFoundError, ServiceBusyError, TemplateNotFoundError, TimeoutError,
} from "@beadrun/sdk/sandbox";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { ExecInput, ExecResult, FileInfo, Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import { quote } from "../vm/runtime.ts";

const timeoutMs = 60 * 60_000;
type BeadBox = InstanceType<typeof BeadSandbox>;
let bound: typeof BeadSandbox | undefined;
const client = () => bound ??= BeadSandbox.forBeadDomain("bead.run");

function mapError(cause: unknown, sandboxId?: string): SandboxError {
  if (cause instanceof SandboxError) return cause;
  const status = cause instanceof BeadError ? cause.statusCode : undefined;
  const code =
    cause instanceof SandboxNotFoundError ? "not_found" :
    cause instanceof FileNotFoundError ? "file_not_found" :
    cause instanceof TemplateNotFoundError || status === 404 ? "not_found" :
    cause instanceof RateLimitError || cause instanceof NotEnoughSpaceError || status === 402 || status === 429 ? "quota" :
    cause instanceof ServiceBusyError || (status !== undefined && status >= 500) ? "unavailable" :
    cause instanceof AuthenticationError ? "auth" :
    cause instanceof InvalidArgumentError ? "invalid_argument" :
    cause instanceof TimeoutError ? "timeout" :
    cause instanceof Error && cause.name === "AbortError" ? "aborted" : "provider";
  // What bead says about a key it refused may repeat the key.
  const reason = code === "auth" ? "the API key was refused. Check it in Accounts." : cause instanceof Error ? cause.message : "unknown error";
  return new SandboxError(`bead request failed: ${reason}`, {
    code,
    provider: "bead",
    sandboxId,
    retryable: code === "unavailable" || code === "quota",
  });
}

async function call<T>(sandboxId: string | undefined, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (cause) {
    throw mapError(cause, sandboxId);
  }
}

function sandboxInfo(info: Awaited<ReturnType<typeof BeadSandbox.getInfo>>): SandboxInfo {
  const { ["sandbox-sdk-key"]: key, ...labels } = info.metadata ?? {};
  return { id: info.sandboxId, key, labels, state: info.state, createdAt: info.startedAt.getTime() };
}

async function execute(box: BeadBox, input: ExecInput): Promise<ExecResult> {
  const deadline = input.timeoutMs > 0 ? AbortSignal.timeout(Math.ceil(input.timeoutMs)) : undefined;
  const signal = deadline && input.signal ? AbortSignal.any([input.signal, deadline]) : deadline ?? input.signal;
  const stopped = { exitCode: null, timedOut: true };
  if (signal?.aborted) return stopped;

  // Read the new session leader before forwarding stdout. setsid may fork, so
  // the SDK command handle's PID need not be the guest process group ID.
  const script = 'printf "%s\\n" "$$"; exec bash -c "$1"';
  let header = "";
  let group = "";
  let reportGroup!: () => void;
  const ready = new Promise<void>((resolve) => { reportGroup = resolve; });
  const handle = await call(box.sandboxId, () => box.commands.run(
    `exec setsid --wait bash -c ${quote(script)} bash ${quote(input.command)}`,
    {
      cwd: input.cwd, envs: input.env, stdin: input.stdin !== undefined,
      background: true, timeoutMs: 0, retainOutput: false,
      onStdout(text) {
        if (!group) {
          header += text;
          const end = header.indexOf("\n");
          if (end === -1) return;
          group = header.slice(0, end);
          text = header.slice(end + 1);
          header = "";
          reportGroup();
        }
        if (text) input.onChunk({ stream: "stdout", text });
      },
      onStderr: (text) => input.onChunk({ stream: "stderr", text }),
    },
  ));
  const finished = handle.wait();
  let interrupt!: () => void;
  const interrupted = new Promise<typeof stopped>((resolve) => { interrupt = () => resolve(stopped); });
  signal?.addEventListener("abort", interrupt, { once: true });
  if (signal?.aborted) interrupt();
  let failure: SandboxError | undefined;
  try {
    const run = async () => {
      if (input.stdin !== undefined) {
        await handle.sendStdin(input.stdin, { signal });
        await handle.closeStdin({ signal });
      }
      return { exitCode: (await finished).exitCode ?? null, timedOut: false };
    };
    // Observe an early process exit even while writing stdin.
    void finished.catch(() => {});
    const result = await Promise.race([interrupted, run()]);
    if (!result.timedOut) return result;
  } catch (cause) {
    if (!signal?.aborted && cause instanceof CommandExitError) return { exitCode: cause.exitCode, timedOut: false };
    if (!signal?.aborted) failure = mapError(cause, box.sandboxId);
  } finally {
    signal?.removeEventListener("abort", interrupt);
  }

  await Promise.race([ready, finished.catch((cause) => {
    if (!(cause instanceof CommandExitError)) throw mapError(cause, box.sandboxId);
  })]);
  if (group) {
    if (!/^[1-9][0-9]*$/.test(group)) throw new SandboxError("Invalid bead command group.", { code: "provider" });
    await call(box.sandboxId, () => box.commands.run(
      `kill -KILL -- -${group} 2>/dev/null || ! kill -0 -- -${group} 2>/dev/null`,
    ));
  }
  if (failure) throw failure;
  return stopped;
}

function fileInfo(entry: Awaited<ReturnType<BeadBox["files"]["getInfo"]>>): FileInfo {
  return {
    path: entry.path,
    type: entry.type === "dir" ? "directory" : entry.type === "symlink" ? "symlink" : "file",
    size: entry.size,
    modifiedAt: entry.modifiedTime?.getTime() ?? 0,
    mode: entry.mode,
  };
}

export function beadNative(apiKey: () => string) {
  let currentKey = apiKey();
  const bead = client();
  const boxes = new Map<string, Promise<BeadBox>>();
  const options = () => {
    const key = apiKey();
    if (key !== currentKey) {
      boxes.clear();
      currentKey = key;
    }
    return { apiKey: key };
  };
  const connected = (id: string, refresh = false) => {
    const opts = options();
    const cached = !refresh && boxes.get(id);
    if (cached) return cached;
    const pending = call(id, () => bead.connect(id, { ...opts, timeoutMs }));
    boxes.set(id, pending);
    void pending.catch(() => {
      if (boxes.get(id) === pending) boxes.delete(id);
    });
    return pending;
  };
  const info = (id: string) => call(id, () => bead.getInfo(id, options()).then(sandboxInfo));
  const list = async (labels: Record<string, string>) => call(undefined, async () => {
    const paginator = bead.list({ ...options(), query: { metadata: { ...labels, "sandbox-sdk": "1" } } });
    const result: SandboxInfo[] = [];
    while (paginator.hasNext) result.push(...(await paginator.nextItems(options())).map(sandboxInfo));
    return result;
  });

  return {
    name: "bead",
    keyMode: "exact",
    commandShell: "bash",
    capabilities: new Set(["pause", "snapshot", "snapshot-delete", "size"]),
    async create(input) {
      input.signal?.throwIfAborted();
      const opts = {
        ...options(),
        idempotencyKey: input.key,
        metadata: { ...input.labels, "sandbox-sdk": "1", "sandbox-sdk-key": input.key ?? "" },
        envs: input.env,
        timeoutMs: input.timeoutMs,
        cpuCount: typeof input.size === "object" ? input.size.cpu : undefined,
        memoryMB: typeof input.size === "object" ? input.size.memoryMb : undefined,
        lifecycle: { onTimeout: "pause" as const },
        network: { allowPublicTraffic: false },
      };
      try {
        const box = input.from === undefined ? await bead.create(opts) : await bead.create(input.from, opts);
        if (opts.apiKey === currentKey) boxes.set(box.sandboxId, Promise.resolve(box));
        return {
          id: box.sandboxId, key: input.key, labels: input.labels,
          state: "running", createdAt: Date.now(),
        };
      } catch (cause) {
        throw mapError(cause);
      }
    },
    async find(key) {
      return (await list({ "sandbox-sdk-key": key })).find((sandbox) => sandbox.key === key);
    },
    connect: info,
    list,
    async destroy(id) {
      boxes.delete(id);
      await call(id, async () => {
        if (!(await bead.kill(id, options()))) throw new SandboxError(`bead sandbox ${id} was not found.`, { code: "not_found", provider: "bead", sandboxId: id });
      });
    },
    exec: async (id, input) => execute(await connected(id), input),
    files: {
      async read(id, path) {
        return call(id, async () => new Uint8Array(await (await connected(id)).files.read(path, { format: "bytes" })));
      },
      async write(id, path, data) {
        await call(id, async () => (await connected(id)).files.write(path, data));
      },
      async list(id, path) {
        return call(id, async () => (await connected(id)).files.list(path).then((entries) => entries.map(fileInfo)));
      },
      async stat(id, path) {
        return call(id, async () => fileInfo(await (await connected(id)).files.getInfo(path)));
      },
      async remove(id, path) {
        await call(id, async () => (await connected(id)).files.remove(path));
      },
      async mkdir(id, path) {
        await call(id, async () => (await connected(id)).files.makeDir(path));
      },
    },
    async previewUrl(id, port) {
      return call(id, async () => {
        const box = await connected(id);
        const headers = box.trafficAccessToken ? { "e2b-traffic-access-token": box.trafficAccessToken } : undefined;
        return { url: `https://${box.getHost(port)}`, headers };
      });
    },
    native: (id) => ({ id }),
    async pause(id) {
      boxes.delete(id);
      await call(id, () => bead.pause(id, options()).then(() => undefined));
    },
    async resume(id) {
      await connected(id, true);
    },
    async snapshot(id) {
      return call(id, async () => ({ id: (await (await connected(id)).createSnapshot()).snapshotId }));
    },
    async deleteSnapshot(id) {
      return call(undefined, () => bead.deleteSnapshot(id, options()));
    },
  } satisfies Provider;
}

export async function beadSetTimeout(apiKey: () => string, sandboxId: string, timeout: number) {
  const key = apiKey();
  const bead = client();
  await call(sandboxId, () => bead.setTimeout(sandboxId, timeout, { apiKey: key }));
}
