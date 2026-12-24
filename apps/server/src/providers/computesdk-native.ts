import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import {
  createHttpClient,
  type CreateInput,
  type ExecInput,
  type ExecResult,
  type Fetch,
  type FileInfo,
  type HttpClient,
  type HttpFailure,
  type Provider,
  type SandboxInfo,
} from "@opencoredev/sandbox-sdk/provider";
import type { SelectOption, VmSize } from "@vmbridge/contracts";
import { openCodeDir, root, setupStampPath, t3DataDir } from "../vm/runtime.ts";
import { execLine } from "./boxd-web.ts";
import { shape, type Market } from "./types.ts";

/**
 * ComputeSDK (computesdk.com) over its HTTP API, as a sandbox-sdk provider. ComputeSDK is a router: one key and one
 * bill for sandboxes at many providers, which it picks from as the settings say. VM Bridge uses its managed accounts
 * only (`byok: "off"` on every create), and sends the settings with each create, so the organization's own routing
 * settings are never changed. The `computesdk` npm package cannot limit managed providers per create, hence fetch.
 *
 * Its snapshots work the same at every provider: an archive of folders, never a whole disk or memory. Only `/root`,
 * `/home`, `/opt`, `/usr/local` and `/workspace` can be saved, so packages installed with apt are not. An archive is
 * unpacked as the sandbox's own user, and fails when that user may not write somewhere. So where that user is not root,
 * `/workspace` is saved from inside the home folder, and `readyScript` moves it back.
 *
 * Saving runs at about 25 MB a second, and fails after 4 minutes. The tools setup installs are 2.8 GB, which is too much
 * for that, and take 15 to 30 seconds to install. So a sleeping VM is saved without them, and new VMs start without a
 * base snapshot.
 */

export interface ComputeSdkSettings {
  /** Managed providers to choose from. Empty: all of them. */
  providers: string[];
  strategy: string;
  /** A standard area such as "us-east". Null: anywhere. */
  region: string | null;
  regionMode: string;
  minDiskGib: number | null;
  /** How long a VM may run before ComputeSDK deletes it. ComputeSDK holds the price of all of it at create. */
  longestRunMs: number;
  /** What a pause must keep, or null when VMs sleep as snapshots. */
  pause: "files" | "memory" | null;
}

export interface Sandbox {
  id: string;
  label: string | null;
  provider: string | null;
  status: "running" | "creating" | "paused" | "destroyed";
  placement: { rateUsd?: { perHour: number } | null } | null;
  timeoutMs: number | null;
  createdAt: string;
  pausedMs: number | null;
  capabilities?: { pause: boolean; extend: boolean };
}

interface Snapshot {
  id: string;
  provider: string;
  status: "creating" | "ready" | "failed" | "deleted" | "cleanup_pending";
  paths: string[] | null;
}

/** One of ComputeSDK's own accounts, with what it charges for each size. No rate: it does not have that size. */
interface ManagedOption {
  account: string;
  provider: string;
  sizes: { name: string; rate: { usd: number; per: string } | null }[];
}

function hourlyRate(sizes: ManagedOption["sizes"], name: string) {
  const rate = sizes.find((size) => size.name === name)?.rate;
  return rate?.per === "hour" ? rate.usd : undefined;
}

export const computeSdkSizes = [
  { size: shape(1, 2), name: "small" },
  { size: shape(2, 4), name: "medium" },
  { size: shape(4, 8), name: "large" },
  { size: shape(8, 16), name: "xlarge" },
  { size: shape(16, 32), name: "2xlarge" },
  { size: shape(32, 64), name: "3xlarge" },
];
/** The size `verify` asks for and prices are shown at: the default one. */
const usualSize = computeSdkSizes[2]!;

/**
 * Used only when picked, with what is wrong there: seen live in December 2026, with a VM on each provider, as ComputeSDK's
 * API tells none of it. Isorun, Briq and Railway fail every snapshot, and Railway cannot pause either. Mosaic and
 * Microsandbox have less free disk than the 3 GB of tools need. Groundbox's image has 2.7 GB in the home folder, so most
 * saves or wakes take too long. A CodeSandbox VM can get stuck so that it cannot be deleted, and costs money until its
 * longest run ends. Blaxel's disk is in memory, and its VMs often stop answering when T3 starts. Amber hangs on files and
 * commands, Miosa runs no commands, Sandbox0 starts no VM, and SF Compute runs one command at a time, so nothing can be
 * started or stopped beside another.
 */
const troubled = new Map([
  ["isorun", "always pauses"],
  ["briq", "always pauses"],
  ["railway", "cannot sleep"],
  ["mosaic", "disk too small"],
  ["microsandbox", "disk too small"],
  ["groundbox", "sleep often fails"],
  ["codesandbox", "deletes often fail"],
  ["blaxel", "often fails"],
  ["amber", "often fails"],
  ["miosa", "not working"],
  ["sandbox0", "not working"],
  ["sfcompute", "not working"],
]);

/**
 * Providers whose own URLs were seen to work for VM Bridge, on every port. The rest get ComputeSDK's tunnel, a program in
 * the VM that a pause can end (E2B, Uno), and that ComputeSDK does not start for minutes at times. Their own URLs are
 * missing (Uno, Archil), under a path (Cloudflare), behind a sign-in (Daytona), lead to one port whichever is asked for
 * (Sprites), make T3 refuse the session (Beam), or are only given once something listens (Sail).
 */
const ownAddress = new Set(["e2b", "superserve", "tensorlake", "novita", "boat", "orble", "vercel", "upstash", "promigence", "lithosbox", "modal", "agent37"]);

/** How a snapshot is named in ComputeSDK's dashboard. */
const snapshotLabel = "VM Bridge sleeping VM";
/** What setup and T3 download again on a wake. */
const reinstalled = [`${root}/npm`, `${root}/gh`, `${root}/t3-home/runtime`, `${openCodeDir}/cli`, `${openCodeDir}/npm-cache`];

const keyLabel = "sandbox-sdk-key";
const inputDir = "/tmp/.sandbox-sdk/input";
const savedDir = ".vmbridge-saved";
const savable = ["/root", "/home", "/opt", "/usr/local"];
const notFoundMarker = "SDK_FILE_NOT_FOUND";
/** ComputeSDK takes 64 KB. */
const commandLimit = 60_000;
/** ComputeSDK takes about 4 MB per file. A multiple of 4, so each part of a longer file is whole base64. */
const fileLimit = 3_000_000;
/** ComputeSDK ends a command after 790 s. */
const longestCommandMs = 780_000;
/** A keepalive comes every 15 s. */
const silentMs = 60_000;
/** The first commands after a create or resume can fail for a while: 30 s was seen. */
const readyMs = 60_000;
const writeMs = 15_000;
/** At times ComputeSDK starts no tunnel for a while: almost 3 minutes was seen. */
const urlMs = 3 * 60_000;
/** ComputeSDK gives up after about 4 minutes. With the 5 its script may take, a VM moved before its end can still be paused after. */
const snapshotMs = 5 * 60_000;
const deleteMs = 5 * 60_000;
/** How far back build tests count: about four runs. */
const buildTestMs = 28 * 24 * 60 * 60_000;
/** A new VM waits for the tests, so a slow answer is not worth it. */
const marketTimeoutMs = 10_000;

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const fail = (message: string, code: ErrorCode, sandboxId?: string) => new SandboxError(message, { code, provider: "computesdk", sandboxId });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What ComputeSDK said about a failed call, kept as the error's cause. */
export class ComputeSdkProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    /** The sandbox a failed create left behind, destroyed or not. */
    readonly sandboxId: string | undefined,
    /** The longest run the only provider asked for allows, when that is why it was refused. */
    readonly maxTimeoutMs: number | undefined,
  ) {
    super(`HTTP ${status}${code ? ` ${code}` : ""}`);
  }
}

const object = (value: unknown) => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

function problem(failure: HttpFailure) {
  if (failure.kind !== "status") return undefined;
  const details = object(object(failure.body.json).details);
  const maxTimeoutMs = Array.isArray(details.providers) ? object(details.providers[0]).maxTimeoutMs : undefined;
  return new ComputeSdkProblem(
    failure.status,
    failure.body.code,
    typeof details.sandboxId === "string" && /^[\w-]{1,64}$/.test(details.sandboxId) ? details.sandboxId : undefined,
    typeof maxTimeoutMs === "number" ? maxTimeoutMs : undefined,
  );
}

const problemOf = (error: unknown) => (error instanceof SandboxError && error.cause instanceof ComputeSdkProblem ? error.cause : undefined);

const tooDear =
  "ComputeSDK could not set aside the price of this VM, which it does for the longest run you allow. Pick a shorter longest run in Accounts, add credit, or raise the API key's spend limit.";

/** Refusals that need a person, in words that say what to do. Anything else keeps ComputeSDK's own message. */
export function computeSdkError(error: unknown): unknown {
  const cause = problemOf(error);
  if (!(error instanceof SandboxError) || !cause) return error;
  const message =
    cause.status === 401
      ? "ComputeSDK refused the API key. Check it, or create a new one in ComputeSDK's settings, under API keys."
      : cause.status === 402
        ? tooDear
        : undefined;
  if (!message) return error;
  return new SandboxError(message, { code: error.code, provider: "computesdk", sandboxId: error.sandboxId, cause });
}

const names: Record<string, string> = { e2b: "E2B", sfcompute: "SF Compute", codesandbox: "CodeSandbox" };
export const providerName = (id: string) => names[id] ?? id.charAt(0).toUpperCase() + id.slice(1);

/** The labels go in the sandbox's one label, as a query string, which ComputeSDK can search. */
function info(sandbox: Sandbox): SandboxInfo {
  const { [keyLabel]: key, ...labels } = Object.fromEntries(new URLSearchParams(sandbox.label ?? ""));
  return { id: sandbox.id, key, labels, state: sandbox.status === "paused" ? "paused" : "running", createdAt: Date.parse(sandbox.createdAt) };
}

/** Calls each `event` of a server-sent event stream with its JSON data. */
async function readEvents(body: ReadableStream<Uint8Array>, onEvent: (name: string, data: Record<string, unknown>) => void) {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split("\n\n");
    buffer = events.pop() ?? "";
    for (const event of events) {
      const field = (name: string) => event.split("\n").find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
      const data = field("data");
      if (data) onEvent(field("event") ?? "", object(JSON.parse(data)));
    }
  }
}

const asRoot = `root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi; }`;

/** Makes a new sandbox usable: `/workspace` moved back from `saved` when a snapshot has it there, and owned by the sandbox's user. */
const readyScript = (saved?: string) => `set -e
${asRoot}
${
  // Into the folder rather than in its place: Upstash has a disk there, and runs commands from a folder on it.
  saved
    ? `if [ -d ${quote(`${saved}/workspace`)} ]; then
  root mkdir -p /workspace
  root cp -alf ${quote(`${saved}/workspace/.`)} /workspace/ 2>/dev/null || root cp -af ${quote(`${saved}/workspace/.`)} /workspace/
  root chown -Rh "$(id -u):$(id -g)" /workspace
  root rm -rf ${quote(saved)}
fi`
    : ""
}
[ -w /workspace ] || { root mkdir -p /workspace; root chown "$(id -u):$(id -g)" /workspace; }
umask 077
mkdir -p ${inputDir}`;

/**
 * Ends what VM Bridge started, which all has T3CODE_HOME in its environment, as a snapshot reads files one after the
 * other: a database written meanwhile would be saved broken. T3 is killed, not asked to stop, so it goes on with its
 * turns when it starts again. The rest gets 5 seconds.
 */
const stopScript = `keep=" "
p=$$
while [ "\${p:-0}" -gt 1 ]; do keep="$keep$p "; p="$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$p/status")"; done
ours() {
  for d in /proc/[0-9]*; do
    case "$keep" in *" \${d#/proc/} "*) continue ;; esac
    if tr '\\0' '\\n' < "$d/environ" 2>/dev/null | grep -q '^T3CODE_HOME='; then echo "\${d#/proc/}"; fi
  done
}
for p in $(ours); do
  if tr '\\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -qF -- ${t3DataDir}; then kill -9 "$p" 2>/dev/null; fi
done
kill $(ours) 2>/dev/null
for i in 1 2 3 4 5 6 7 8 9 10; do [ -n "$(ours)" ] || break; sleep 0.5; done
kill -9 $(ours) 2>/dev/null
true`;

/** Without the stamp, setup runs when the VM wakes, and installs these again. */
const slimScript = `rm -rf ${reinstalled.join(" ")} ${setupStampPath} "$2/.npm/_cacache" || exit 1`;

/** Puts `/workspace` in the home folder for the snapshot, as hard links where it can, which take no time or space. */
const stageScript = `saved="$2/${savedDir}"
rm -rf "$saved" && mkdir -p "$saved" || exit 1
cp -al /workspace "$saved/workspace" 2>/dev/null || { rm -rf "$saved/workspace"; cp -a /workspace "$saved/workspace"; } || exit 1
chown -Rh "$1" "$2" || exit 1`;

export type ComputeSdkProvider = Provider<{ client: HttpClient<"api"> }, "size" | "pause" | "snapshot" | "snapshot-delete"> & {
  /** Throws a readable error when the key is refused, or no provider can serve the settings. */
  verify(): Promise<void>;
  /** Every managed provider, in the order ComputeSDK prefers them, with its price at the usual size, or what is wrong there. */
  managed(): Promise<SelectOption[]>;
  /** The managed providers the settings allow, with their prices, and how fast each was in ComputeSDK's build tests. */
  market(): Promise<Market>;
  sandbox(id: string): Promise<Sandbox>;
  /** Lets a sandbox run for `runningMs` in total, not counting time paused. */
  extend(id: string, runningMs: number): Promise<Sandbox>;
  /**
   * Saves `/workspace` and the home folder of a VM going to sleep, which ends what runs there and removes the installed
   * tools. `saving` gets the snapshot's ID as the save starts. One that fails is the caller's to delete.
   */
  save(id: string, saving?: (snapshot: string) => void): Promise<string>;
};

export function computeSdk(apiKey: () => string, settings: () => ComputeSdkSettings, fetch?: Fetch): ComputeSdkProvider {
  const client = createHttpClient({
    provider: "computesdk",
    label: "ComputeSDK",
    planes: { api: { baseUrl: "https://platform.computesdk.com/api/v1", auth: () => ({ authorization: `Bearer ${apiKey()}` }) } },
    defaultPlane: "api",
    fetch,
    timeoutMs: 60_000,
    secrets: () => [apiKey()],
    credentialPatterns: [/csdk_[\w-]+/g],
    mapError: (failure) => {
      if (failure.kind !== "status") return undefined;
      if (failure.status === 402) return "quota";
      // A 404 too, which would otherwise read as a VM that no longer exists.
      if (failure.body.code === "no_provider_fits") return "unsupported";
      return undefined;
    },
    cause: problem,
  });

  const call = async <T>(request: () => Promise<T>): Promise<T> => {
    try {
      return await request();
    } catch (error) {
      throw computeSdkError(error);
    }
  };

  const json = async <T>(method: "GET" | "POST" | "DELETE", path: string, options: { id?: string; query?: Record<string, string | number | undefined>; body?: unknown; timeoutMs?: number } = {}) =>
    (await client.json({ method, path, sandboxId: options.id, query: options.query, body: options.body, timeoutMs: options.timeoutMs, detail: "message" })) as T;

  const sandboxPath = (id: string) => `/sandboxes/${encodeURIComponent(id)}`;
  const previews = new Map<string, string>();
  const forget = (id: string) => {
    for (const name of previews.keys()) if (name.startsWith(`${id}:`)) previews.delete(name);
  };

  async function sandbox(id: string) {
    const found = (await json<{ sandbox: Sandbox }>("GET", sandboxPath(id), { id })).sandbox;
    if (found.status === "destroyed") throw fail("ComputeSDK deleted this VM", "not_found", id);
    return found;
  }

  /** Every sandbox carrying `labels`. ComputeSDK searches for the first one, the rest are checked here. */
  async function search(labels: Record<string, string>) {
    const [first] = Object.entries(labels);
    const found: SandboxInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = await json<{ sandboxes: Sandbox[]; nextCursor: string | null }>("GET", "/sandboxes", {
        query: { status: "active", limit: 200, q: first && new URLSearchParams([first]).toString(), cursor },
      });
      found.push(...page.sandboxes.map(info));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return found.filter((entry) => Object.entries(labels).every(([name, value]) => (name === keyLabel ? entry.key : entry.labels[name]) === value));
  }

  /** Runs one command, sending its output to `onChunk` as it arrives, and returns its exit code. */
  async function run(id: string, command: string, timeoutMs: number, onChunk?: ExecInput["onChunk"], signal?: AbortSignal) {
    const response = await client.stream({
      method: "POST",
      path: `${sandboxPath(id)}/commands`,
      sandboxId: id,
      body: { command, timeoutMs },
      startupTimeoutMs: silentMs,
      idleTimeoutMs: silentMs,
      signal,
      detail: "message",
    });
    let exitCode: number | undefined;
    let reason: string | undefined;
    if (response.body) {
      await readEvents(response.body, (name, data) => {
        if ((name === "stdout" || name === "stderr") && typeof data.chunk === "string") onChunk?.({ stream: name, text: data.chunk });
        if (name === "exit" && typeof data.exitCode === "number") exitCode = data.exitCode;
        if (name === "error" && typeof data.error === "string") reason = data.error;
      });
    }
    if (exitCode === undefined) throw fail(reason ? `ComputeSDK: ${reason.slice(0, 300)}` : "ComputeSDK lost the command before it ended", "provider", id);
    return exitCode;
  }

  /** Runs a short guest command and returns its stdout. Any failure is the operation's failure. */
  async function raw(id: string, command: string, timeoutMs = 60_000) {
    let stdout = "";
    let stderr = "";
    // Named, as providers differ in the shell they run commands with.
    const exitCode = await run(id, `exec sh -c ${quote(command)}`, timeoutMs, ({ stream, text }) => {
      if (stream === "stdout") stdout += text;
      else stderr += text;
    });
    if (exitCode !== 0) throw fail(`A command on the VM failed: ${stderr.trim().slice(-300) || `exit code ${exitCode}`}`, "provider", id);
    return stdout;
  }

  async function writeFile(id: string, path: string, data: Uint8Array, mode?: number) {
    // Just after a resume, writes can be refused for some seconds more than commands. Repeating one does no harm.
    const send = (to: string, content: string) =>
      persist(writeMs, () => json("POST", `${sandboxPath(id)}/files`, { id, body: { path: to, content } }), (error) => problemOf(error)?.status === 502);
    const chmod = mode === undefined ? "" : ` && chmod ${mode.toString(8)} -- ${quote(path)}`;
    // ComputeSDK takes text. Anything else, or anything longer, goes up as parts in base64.
    if (data.length <= fileLimit) {
      let text: string | undefined;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
      } catch {}
      if (text !== undefined) {
        await send(path, text);
        if (chmod) await raw(id, `true${chmod}`);
        return;
      }
    }
    const encoded = Buffer.from(data).toString("base64");
    const part = `${inputDir}/${crypto.randomUUID()}`;
    const parts: string[] = [];
    try {
      for (let start = 0; start < encoded.length; start += fileLimit) {
        parts.push(`${part}.${parts.length}`);
        await send(parts.at(-1)!, encoded.slice(start, start + fileLimit));
      }
      await raw(id, `mkdir -p -- "$(dirname -- ${quote(path)})" && cat ${parts.join(" ")} | base64 -d > ${quote(path)}${chmod}`);
    } finally {
      await raw(id, `rm -f -- ${parts.join(" ")}`).catch(() => {});
    }
  }

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    const stopped = { exitCode: null, timedOut: true };
    if (input.signal?.aborted) return stopped;
    const tag = `vmbridge-exec-${crypto.randomUUID()}`;
    // Stdin, and a command over ComputeSDK's limit, go up as files the command removes as it starts. They can hold
    // sign-ins, so they go in a folder only the VM's user can open, and are removed below if the command never ran.
    const uploads: string[] = [];
    const upload = async (text: (path: string) => string) => {
      const path = `${inputDir}/${crypto.randomUUID()}`;
      uploads.push(path);
      await writeFile(id, path, new TextEncoder().encode(text(path)));
      return path;
    };
    const timeoutMs = Math.min(input.timeoutMs, longestCommandMs);
    let ran = false;
    let onAbort = () => {};
    try {
      const { stdin } = input;
      let line = execLine({ ...input, timeoutMs }, stdin ? await upload(() => stdin) : undefined, tag);
      if (line.length > commandLimit) {
        const long = line;
        // `sh` keeps reading the script it opened after the script removes itself.
        line = `exec sh ${quote(await upload((path) => `rm -f -- ${quote(path)}\n${long}\n`))}`;
      }
      if (input.signal?.aborted) return stopped;
      const started = Date.now();
      // ComputeSDK's own limit only backs up `timeout` in the VM, which ends the command and its children first.
      const running = run(id, line, timeoutMs + 10_000, (chunk) => input.signal?.aborted || input.onChunk(chunk));
      running.catch(() => {});
      const aborted = new Promise<"aborted">((resolve) => {
        onAbort = () => resolve("aborted");
        input.signal?.addEventListener("abort", onAbort, { once: true });
      });
      const outcome = await Promise.race([running, aborted]);
      if (outcome === "aborted") {
        // `timeout` leads the command's process group. Some images have no pgrep. `[v]` keeps the pattern from matching this command.
        await raw(
          id,
          `for d in /proc/[0-9]*; do if tr '\\0' ' ' < "$d/cmdline" 2>/dev/null | grep -q ${quote(`[v]${tag.slice(1)}`)}; then p="\${d#/proc/}"; kill -9 -"$p" 2>/dev/null; kill -9 "$p" 2>/dev/null; fi; done; true`,
        );
        return stopped;
      }
      ran = true;
      // 124 is `timeout`'s own exit code, 137 its kill after the grace period.
      const timedOut = (outcome === 124 || outcome === 137) && Date.now() - started >= timeoutMs;
      return { exitCode: timedOut ? null : outcome, timedOut };
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      if (uploads.length > 0 && !ran) await raw(id, `rm -f -- ${uploads.map(quote).join(" ")}`).catch(() => {});
    }
  }

  const statLine = `stat -c '%F|%s|%Y|%a'`;
  const fileInfo = (path: string, line: string): FileInfo => {
    const [type = "", size = "0", modified = "0", mode = "0"] = line.split("|");
    return {
      path,
      type: type === "directory" ? "directory" : type === "symbolic link" ? "symlink" : "file",
      size: Number(size),
      modifiedAt: Number(modified) * 1000,
      mode: Number.parseInt(mode, 8) & 0o777,
    };
  };

  /** Runs `command` on a path that must exist. */
  async function onFile(id: string, path: string, command: string, exists = `[ -e ${quote(path)} ] || [ -L ${quote(path)} ]`) {
    const out = await raw(id, `if ${exists}; then ${command}; else echo ${notFoundMarker}; fi`);
    if (out.trim() === notFoundMarker) throw fail("File does not exist", "file_not_found", id);
    return out;
  }

  /** Repeats `attempt` every second until it works, for up to `ms`, as long as its errors may pass. */
  async function persist<T>(ms: number, attempt: () => Promise<T>, mayPass: (error: unknown) => boolean) {
    const deadline = Date.now() + ms;
    for (;;) {
      try {
        return await attempt();
      } catch (error) {
        if (!mayPass(error) || Date.now() >= deadline) throw error;
      }
      await wait(1_000);
    }
  }

  /** Runs `script` once the sandbox takes commands. */
  const ready = (id: string, script: string) => persist(readyMs, () => raw(id, script), () => true);

  /** The public URL of a port. Just after a create, a VM can have none yet. */
  async function urlOf(id: string, port: number) {
    const known = previews.get(`${id}:${port}`);
    if (known) return known;
    const path = `${sandboxPath(id)}/urls`;
    const { provider } = await sandbox(id);
    // A POST asks for the provider's own, a GET for the tunnel.
    const own = provider !== null && ownAddress.has(provider);
    const deadline = Date.now() + urlMs;
    for (;;) {
      try {
        const { url } = await (own ? json<{ url: string }>("POST", path, { id, body: { port } }) : json<{ url: string }>("GET", path, { id, query: { port } }));
        if (own || new URL(url).hostname.endsWith(".ngrok.dev")) {
          previews.set(`${id}:${port}`, url);
          return url;
        }
        // Until the tunnel is up, a GET answers with the provider's own URL, if there is one. Not kept, as it may not work.
        if (Date.now() >= deadline) return url;
      } catch (error) {
        // Without a tunnel, a GET is refused where the provider has no URL of its own, and gets no answer on Sail.
        const none = problemOf(error)?.status === 502 || (error instanceof SandboxError && error.code === "timeout");
        if (!none || Date.now() >= deadline) throw error;
      }
      await wait(1_000);
    }
  }

  /** The create request the settings ask for. */
  function request(size: CreateInput["size"] | undefined, chosen = settings()) {
    const name = typeof size === "object" ? computeSdkSizes.find((entry) => entry.size.vcpus === size.cpu && entry.size.memoryGb * 1024 === size.memoryMb)?.name : usualSize.name;
    if (!name) throw fail("ComputeSDK has no VM of this size", "unsupported");
    return {
      byok: "off",
      size: name,
      strategy: chosen.strategy,
      only: chosen.providers,
      ignore: chosen.providers.length ? [] : [...troubled.keys()],
      region: chosen.region ? [chosen.region] : undefined,
      regionMode: chosen.region ? chosen.regionMode : undefined,
      minDiskGib: chosen.minDiskGib ?? undefined,
      requirePause: chosen.pause ?? undefined,
      timeoutMs: chosen.longestRunMs,
    };
  }
  type CreateRequest = ReturnType<typeof request>;
  /** As ComputeSDK takes it: it refuses empty lists. */
  const sent = (body: CreateRequest) => ({ ...body, only: body.only.length ? body.only : undefined, ignore: body.ignore.length ? body.ignore : undefined });

  const snapshotPath = (id: string) => `/snapshots/${encodeURIComponent(id)}`;

  /**
   * The create request that wakes a sleeping VM: at the provider it was, whatever is picked now, as its home folder fits
   * that image. The region set now still counts, as it can be about where files may be.
   */
  async function restoring(from: string, body: CreateRequest) {
    const { snapshot } = await json<{ snapshot: Snapshot }>("GET", snapshotPath(from));
    const [first] = snapshot.paths ?? [];
    if (snapshot.status !== "ready" || !first) throw fail("The snapshot no longer exists", "not_found");
    return {
      body: { ...body, only: [snapshot.provider], ignore: [], minDiskGib: undefined, requirePause: undefined },
      script: readyScript(first === "/workspace" ? undefined : `${first}/${savedDir}`),
    };
  }

  const managedOptions = async () => {
    const { options } = await json<{ options: ManagedOption[] }>("GET", "/sandboxes/options", { timeoutMs: marketTimeoutMs });
    return options.filter((option) => option.account === "managed");
  };

  /**
   * ComputeSDK runs a build on every provider about once a week. The middle of the runs in the last weeks, in seconds,
   * or null for a provider that failed most of two or more.
   */
  async function builds(): Promise<Market["builds"]> {
    const since = new Date(Date.now() - buildTestMs).toISOString();
    const { items } = await json<{ items: { participants: { provider: string; taskCount: number; successCount: number; latencyMs: { p50: number | null } | null }[] }[] }>(
      "GET",
      "/benchmarks/~/computesdk/sandbox-dax/results",
      { query: { since }, timeoutMs: marketTimeoutMs },
    );
    const runs = Map.groupBy(items.flatMap((item) => item.participants).filter((run) => run.taskCount > 0), (run) => run.provider);
    const result: Market["builds"] = {};
    for (const [provider, all] of runs) {
      const seconds = all.flatMap((run) => (run.successCount > 0 && run.latencyMs?.p50 ? [run.latencyMs.p50 / 1000] : [])).toSorted((a, b) => a - b);
      if (seconds.length * 2 >= all.length) result[provider] = seconds[Math.floor(seconds.length / 2)]!;
      else if (all.length > 1) result[provider] = null;
    }
    return result;
  }

  /** Deletes a sandbox. CodeSandbox takes up to 70 s, and when that is too long ComputeSDK refuses the next tries for a while. */
  async function destroy(id: string) {
    const deadline = Date.now() + deleteMs;
    for (;;) {
      try {
        await json("DELETE", sandboxPath(id), { id, timeoutMs: 2 * 60_000 });
        return;
      } catch (error) {
        const status = problemOf(error)?.status;
        if ((status !== 409 && status !== 503) || Date.now() >= deadline) throw error;
      }
      await wait(5_000);
    }
  }

  async function create(input: CreateInput) {
    if (Object.keys(input.env ?? {}).length > 0) throw fail("ComputeSDK sets no environment at create", "unsupported");
    const asked = request(input.size);
    const { body, script } = input.from ? await restoring(input.from, asked) : { body: asked, script: readyScript() };
    const label = new URLSearchParams({ ...input.labels, ...(input.key ? { [keyLabel]: input.key } : {}) }).toString();
    const failed: string[] = [];
    let { timeoutMs } = body;
    for (;;) {
      let made: Sandbox | undefined;
      try {
        const only = body.only.filter((provider) => !failed.includes(provider));
        made = (
          await json<{ sandbox: Sandbox }>("POST", "/sandboxes", {
            body: { ...sent({ ...body, only, ignore: [...body.ignore, ...failed], timeoutMs }), label, ports: input.ports, snapshotId: input.from },
            timeoutMs: 3 * 60_000,
          })
        ).sandbox;
        await ready(made.id, script);
        return info(made);
      } catch (error) {
        const cause = problemOf(error);
        // A sleeping VM must wake even when longer runs than its provider allows were picked since.
        if (input.from && cause?.maxTimeoutMs && cause.maxTimeoutMs < timeoutMs) {
          timeoutMs = cause.maxTimeoutMs;
          continue;
        }
        if (input.from && body.region && cause?.code === "no_provider_fits") {
          throw fail(`${providerName(body.only[0]!)}, which has this VM's files, cannot start it in the region set in Accounts. Set another region there, or let VMs start anywhere, and try again`, "unsupported");
        }
        // ComputeSDK tries another provider when one refuses, but not when a sandbox turns out not to work.
        const left = made?.id ?? cause?.sandboxId;
        const provider = made?.provider ?? (left && (await json<{ sandbox: Sandbox }>("GET", sandboxPath(left)).catch(() => undefined))?.sandbox.provider);
        // Not waited for, as it can take minutes. The idle check for leftover VMs deletes it if this fails.
        if (left) void destroy(left).catch(() => {});
        if (!provider || failed.length === 2 || body.only.length === failed.length + 1) throw error;
        failed.push(provider);
      }
    }
  }

  async function save(id: string, saving?: (snapshot: string) => void) {
    const [owner = "", home = ""] = (await raw(id, `echo "$(id -u):$(id -g) $HOME"`)).trim().split(" ");
    const homeSaved = savable.some((folder) => home.startsWith(folder));
    const direct = owner.startsWith("0:") || !homeSaved;
    const script = [stopScript, slimScript, ...(direct ? [] : [stageScript])].join("\n");
    await raw(id, `${asRoot}\nroot env -u T3CODE_HOME sh -c ${quote(script)} _ ${quote(owner)} ${quote(home)}`, 5 * 60_000);
    const paths = [...(direct ? ["/workspace"] : []), ...(homeSaved ? [home] : [])];

    const made = (await json<{ snapshot: Snapshot }>("POST", `${sandboxPath(id)}/snapshots`, { id, body: { label: snapshotLabel, paths } })).snapshot;
    saving?.(made.id);
    // Deleting the sandbox before the files are safe would lose them.
    const deadline = Date.now() + snapshotMs;
    let { status } = made;
    while (status === "creating" && Date.now() < deadline) {
      await wait(1_000);
      // A read that fails says nothing about the save, which goes on: the next one asks again.
      status = await json<{ snapshot: Snapshot }>("GET", snapshotPath(made.id)).then(({ snapshot }) => snapshot.status, () => status);
    }
    if (status === "ready") return made.id;
    throw fail("ComputeSDK could not save the VM's files. It gives up after about 4 minutes, so with several GB of files, delete what you do not need", "provider", id);
  }

  return {
    name: "computesdk",
    keyMode: "best-effort",
    capabilities: new Set(["size", "pause", "snapshot", "snapshot-delete"] as const),

    verify: () =>
      call(async () => {
        const { plan } = await json<{ plan: { ok: boolean; reason?: string; requiredHoldUsd?: number | null } }>("POST", "/sandboxes", {
          body: { ...sent(request(undefined)), label: "VM Bridge check", dryRun: true },
        });
        if (plan.ok) return;
        if (plan.reason === "insufficient_credits" || plan.reason === "api_key_spend_limit") {
          throw fail(plan.requiredHoldUsd ? `${tooDear} One VM needs $${plan.requiredHoldUsd.toFixed(2)}.` : tooDear, "quota");
        }
        throw fail(`No provider can run a VM with these settings${plan.reason ? ` (${plan.reason})` : ""}`, "unsupported");
      }),

    managed: () =>
      call(async () => {
        return (await managedOptions()).map(({ provider, sizes }) => {
          const usd = hourlyRate(sizes, usualSize.name);
          const price = usd === undefined ? `No ${usualSize.size.label}` : `$${usd.toFixed(usd < 0.1 ? 3 : 2)}/h`;
          return { value: provider, label: providerName(provider), detail: troubled.get(provider) ?? price };
        });
      }),

    market: () =>
      call(async () => {
        // Prices are needed to pick. Without the tests, the ones built into VM Bridge do.
        const [options, tested] = await Promise.all([managedOptions(), builds().catch(() => ({}))]);
        const { providers } = settings();
        const allowed = options.filter(({ provider }) => (providers.length ? providers.includes(provider) : !troubled.has(provider)));
        return {
          providers: allowed.map(({ provider, sizes }) => {
            const hourly: Partial<Record<VmSize, number>> = {};
            for (const { size, name } of computeSdkSizes) {
              const usd = hourlyRate(sizes, name);
              if (usd !== undefined) hourly[size.id] = usd;
            }
            return { id: provider, name: providerName(provider), hourly };
          }),
          builds: tested,
        };
      }),

    sandbox: (id) => call(() => sandbox(id)),

    extend: (id, runningMs) => call(async () => (await json<{ sandbox: Sandbox }>("POST", `${sandboxPath(id)}/extend`, { id, body: { timeoutMs: Math.round(runningMs) } })).sandbox),

    create: (input) => call(() => create(input)),
    find: (key) => call(async () => (await search({ [keyLabel]: key }))[0]),
    connect: (id) => call(async () => info(await sandbox(id))),
    list: (labels) => call(() => search(labels)),

    destroy: (id) =>
      call(async () => {
        await destroy(id);
        forget(id);
      }),

    pause: (id) => call(async () => void (await json("POST", `${sandboxPath(id)}/pause`, { id, timeoutMs: 3 * 60_000 }))),

    resume: (id) =>
      call(async () => {
        await json("POST", `${sandboxPath(id)}/resume`, { id, timeoutMs: 3 * 60_000 });
        // A pause can end a tunnel, and changes Promigence's own URLs.
        forget(id);
        await ready(id, "true");
      }),

    snapshot: (id) => call(async () => ({ id: await save(id) })),
    save: (id, saving) => call(() => save(id, saving)),

    deleteSnapshot: (id) =>
      call(async () => {
        await json("DELETE", snapshotPath(id)).catch((error: unknown) => {
          // Gone already, such as when VM Bridge stopped before it noted the delete.
          if (problemOf(error)?.status !== 404) throw error;
        });
        return true;
      }),

    exec: (id, input) => call(() => exec(id, input)),

    files: {
      writeCreatesParents: true,
      writeSupportsMode: true,
      read: (id, path) => call(async () => new Uint8Array(Buffer.from(await onFile(id, path, `base64 < ${quote(path)}`, `[ -f ${quote(path)} ]`), "base64"))),
      write: (id, path, data, options) => call(() => writeFile(id, path, data, options?.mode)),
      stat: (id, path) => call(async () => fileInfo(path, (await onFile(id, path, `${statLine} -- ${quote(path)}`)).trim())),
      list: (id, path) =>
        call(async () => {
          // Names in base64, as they can hold line breaks.
          const out = await onFile(
            id,
            path,
            `cd -- ${quote(path)} && for f in * .[!.]* ..?*; do if [ -e "$f" ] || [ -L "$f" ]; then echo "$(${statLine} -- "$f")|$(printf %s "$f" | base64 | tr -d '\\n')"; fi; done`,
            `[ -d ${quote(path)} ]`,
          );
          return out
            .split("\n")
            .filter(Boolean)
            .map((line) => fileInfo(`${path.replace(/\/+$/, "")}/${Buffer.from(line.slice(line.lastIndexOf("|") + 1), "base64").toString()}`, line));
        }),
      mkdir: (id, path) => call(async () => void (await raw(id, `mkdir -p -- ${quote(path)}`))),
      remove: (id, path, { recursive }) => call(async () => void (await onFile(id, path, `rm -f${recursive ? "r" : ""} -- ${quote(path)}`))),
    },

    // Public: the random host name is all that guards it, and T3 asks for a token itself.
    previewUrl: (id, port) => call(async () => ({ url: await urlOf(id, port) })),

    native: () => ({ client }),
  };
}
