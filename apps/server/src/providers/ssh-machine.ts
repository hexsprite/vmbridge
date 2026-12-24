import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import type { Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import { devRelayFile, devRelayPort, opencodePort } from "../vm/opencode.ts";
import { checkoutRoot, claimFile, quote, t3Port } from "../vm/runtime.ts";
import { parseClaim } from "./aws.ts";
import { sdkDriver } from "./sdk.ts";
import { sshDir, sshFailed, sshKey, sshProblem, sshReason, sshSandbox, sshTransport, type SshTarget, type Transport } from "./ssh.ts";
import { required, type Driver, type MachineInfo, type ProviderDefinition } from "./types.ts";

/**
 * Linux machines the user already has, listed by address in Accounts and reached over SSH (see ssh.ts). They stay the
 * user's: VM Bridge never restarts or wipes one, never uses sudo there, and keeps everything it installs in one folder.
 * That folder holds a claim, a file that says which VM has the machine, so one machine has one VM even with several VM
 * Bridges. Sleep stops T3 and OpenCode and leaves the machine on. Deleting the VM removes the folder.
 */

const cannotSignIn = "VM Bridge cannot sign in to";

/** What a claim script exits with when another VM holds the machine. */
const heldExit = 45;

const fail = (message: string, code: ErrorCode, sandboxId?: string) => new SandboxError(message, { code, provider: "ssh", sandboxId });

/** A machine from the settings, as user@host or user@host:port, or null. Its canonical form names it everywhere else. */
function parseMachine(text: string) {
  const [, user, host, port = "22"] = /^([A-Za-z_][\w.-]*)@(\[[\dA-Fa-f:.]+\]|[A-Za-z\d][\w.-]*)(?::(\d{1,5}))?$/.exec(text) ?? [];
  if (!user || !host || Number(port) < 1 || Number(port) > 65535) return null;
  return { address: `${user}@${host}:${port}`, target: { user, host: host.replace(/^\[|\]$/g, ""), port: Number(port) } satisfies SshTarget };
}

const listed = (value: string | undefined) => (value ?? "").split(/[\s,]+/).filter(Boolean);

/** Addresses from the saved setting, in order, without repeats. Ones it cannot read are left out: `verify` names them. */
export const machineAddresses = (value: string | undefined) => [...new Set(listed(value).flatMap((text) => parseMachine(text)?.address ?? []))];

/** A VM's sandbox ID: its machine and its own claim on it, so nothing done for this VM can reach the machine's next one. */
const sandboxId = (address: string, key: string) => `${address}#${key}`;
function splitId(id: string) {
  const at = id.lastIndexOf("#");
  return { address: id.slice(0, at), key: id.slice(at + 1) };
}

interface SshMachineOptions {
  machines: string[];
  /** For tests: the folder checkouts go in. Default: /workspace. */
  workspace?: string;
  /** For tests: where the dev server relay notes its process. */
  relayFile?: string;
  /** For tests: the folder of VM Bridge's SSH key and the machines' host keys. */
  dir?: string;
  /** For tests: the host keys this computer's own ssh knows. */
  knownHosts?: string;
  /** For tests: the ports VM Bridge's programs listen on. */
  ports?: number[];
  /** For tests. Default: SSH (ssh.ts). */
  transport?: Transport;
}

type SshMachineProvider = Provider<Record<string, never>, "pause"> & {
  verify(): Promise<void>;
  machine(id: string): Promise<MachineInfo>;
  reverse: NonNullable<Transport["reverse"]>;
};

function sshMachines(options: SshMachineOptions): SshMachineProvider {
  const { workspace = checkoutRoot, relayFile = devRelayFile, dir = sshDir("ssh"), knownHosts = join(homedir(), ".ssh/known_hosts"), ports = [t3Port, opencodePort, devRelayPort] } = options;
  const folder = `${workspace}/.vmbridge`;
  const claim = `${folder}/${claimFile}`;

  /**
   * A machine this computer's own ssh has connected to is held to the host key it had then. Any other is trusted the
   * first time, and refused if its key changes later.
   */
  async function target(address: string) {
    const target = parseMachine(address)?.target;
    if (!target) throw fail(`${address} is not a machine's address.`, "invalid_argument");
    const known = join(dir, "hosts", address);
    if (!existsSync(known)) {
      const name = target.port === 22 ? target.host : `[${target.host}]:${target.port}`;
      const found = Bun.spawn(["ssh-keygen", "-F", name, "-f", knownHosts], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      const keys = (await new Response(found.stdout).text()).split("\n").filter((line) => line && !line.startsWith("#"));
      mkdirSync(join(dir, "hosts"), { recursive: true, mode: 0o700 });
      if (keys.length) writeFileSync(known, `${keys.join("\n")}\n`, { mode: 0o600 });
    }
    return target;
  }

  const transport = options.transport ?? sshTransport(target, () => sshKey(dir), dir);
  const sandbox = sshSandbox({ transport, fail, machine: "the machine" });

  /** What to do about an SSH connection that failed. */
  async function refused(address: string, stderr: string) {
    if (/host key verification failed|identification has changed/i.test(stderr)) {
      return fail(
        `The host key of ${address} is not the one VM Bridge knows, so it did not sign in. If you reinstalled the machine, delete ${join(dir, "hosts", address)} on the computer VM Bridge runs on, then try again.`,
        "auth",
      );
    }
    if (/permission denied/i.test(stderr)) {
      const { user, host, port } = await target(address);
      const { path } = await sshKey(dir);
      return fail(`${cannotSignIn} ${address}. On the computer VM Bridge runs on, run this, then try again: ssh-copy-id -i ${path}.pub -p ${port} ${user}@${host}`, "auth");
    }
    return fail(`VM Bridge could not reach ${address}${sshReason(stderr)}. Check that it is on and that this computer can connect to it.`, "unavailable");
  }

  /** Runs one of the scripts below. They go on stdin, so they work in any login shell. */
  async function script(address: string, body: string) {
    const program = `set -eu\nworkspace=${quote(workspace)}\nfolder=${quote(folder)}\nclaim=${quote(claim)}\nrelay=${quote(relayFile)}\n${body}`;
    const result = await transport.run(address, "sh -s", { stdin: new TextEncoder().encode(program), timeoutMs: 120_000 });
    if (result.exitCode === sshFailed || result.exitCode === null) throw await refused(address, result.stderr);
    const said = result.stderr.trim().split("\n").at(-1) ?? "";
    if (result.exitCode !== 0 && result.exitCode !== heldExit) throw fail(`VM Bridge cannot use ${address}: ${said || `a command failed (exit ${result.exitCode})`}`, "provider");
    return { held: result.exitCode === heldExit, stdout: new TextDecoder().decode(result.stdout) };
  }

  /** The claim on a machine: none, one VM Bridge did not write, or a VM's. */
  async function read(address: string, before = ""): Promise<{ found: "none" | "foreign" } | { found: "claim"; key: string; info: SandboxInfo }> {
    const { stdout } = await script(address, `${before}\n${readScript}`);
    const [state = "", ...rest] = stdout.split("\n");
    if (state === "none") return { found: "none" };
    const { key, createdAt, ...labels } = parseClaim(rest.join("\n")) ?? {};
    if (!key) return { found: "foreign" };
    return { found: "claim", key, info: { id: sandboxId(address, key), key, labels, state: state === "asleep" ? "paused" : "running", createdAt: Number(createdAt) || 0 } };
  }

  /** VMs deleted here, which are gone for certain. */
  const deleted = new Set<string>();

  /** The machine as this VM holds it. */
  async function held(id: string) {
    if (deleted.has(id)) throw fail("This VM was deleted.", "not_found", id);
    const { address, key } = splitId(id);
    const current = await read(address, ifOurs(key, settleScript));
    if (current.found === "claim" && current.key === key) return current.info;
    if (current.found === "claim") throw fail(`${address} holds another VM now.`, "not_found", id);
    // Not "gone": its disk may only not be mounted yet, and the VM's threads would go from VM Bridge with it.
    throw fail(`${address} has no ${folder} any more. If its disk is not mounted, mount it and try again. Otherwise delete this VM.`, "unavailable", id);
  }

  async function all() {
    const claims = await Promise.allSettled(options.machines.map((address) => read(address)));
    // One machine that is off does not hide the others.
    const failed = claims.find((result) => result.status === "rejected");
    if (failed && claims.every((result) => result.status === "rejected")) throw failed.reason;
    return claims.flatMap((result) => (result.status === "fulfilled" && result.value.found === "claim" ? [result.value.info] : []));
  }

  const on = <T,>(id: string, run: (address: string) => T) => run(splitId(id).address);
  const { files } = sandbox;

  return {
    name: "ssh",
    keyMode: "best-effort",
    capabilities: new Set(["pause"] as const),
    // With T3's record of itself in it, the folder is all there is to remove, and nothing in /tmp is mistaken for it.
    processRecordRoot: `${folder}/procs`,

    async verify() {
      const problem = sshProblem("SSH");
      if (problem) throw fail(problem, "unsupported");
      if (!options.machines.length) throw fail("List at least one machine.", "invalid_argument");
      try {
        await Promise.all(options.machines.map((address) => script(address, `if [ -f "$claim" ]; then exit 0; fi\n${checkScript(ports)}`)));
      } catch (error) {
        if (!(error instanceof SandboxError && error.message.startsWith(cannotSignIn))) throw error;
        // Only here, where Accounts shows all of it: the log cuts long errors, and half a key helps nobody.
        throw fail(`${error.message} or, to do it by hand, add this line to ~/.ssh/authorized_keys on the machine: ${(await sshKey(dir)).publicKey}`, "auth");
      }
    },

    async machine(id) {
      const { stdout } = await script(splitId(id).address, `uname -n\nnproc\nawk '/^MemTotal:/ { print $2 }' /proc/meminfo`);
      const [name = "", cpus = "", memoryKb = ""] = stdout.split("\n");
      // It has no price of its own, so the published one counts, which is nothing.
      return { name: name || null, machine: `${cpus} vCPU, ${Math.round(Number(memoryKb) / 1024 ** 2)} GB`, runningHourly: null, asleepHourly: null, spotCapacity: null };
    },

    async create(input) {
      if (input.from !== undefined) throw fail("Your own machines have no snapshots", "unsupported");
      if (Object.keys(input.env ?? {}).length > 0) throw fail("Your own machines get no environment at create", "unsupported");
      const { key, labels } = input;
      if (!key) throw fail("A VM needs a key to claim a machine", "invalid_argument");
      const createdAt = Date.now();
      const problems: unknown[] = [];
      for (const address of options.machines) {
        try {
          const text = JSON.stringify({ ...labels, key, createdAt: String(createdAt) });
          const { held } = await script(address, claimScript(key, text, input.ports ?? ports));
          if (held) continue;
          const id = sandboxId(address, key);
          deleted.delete(id);
          return { id, key, labels, state: "running", createdAt };
        } catch (error) {
          problems.push(error);
        }
      }
      if (problems.length) throw problems[0];
      throw fail("Every machine you listed has a VM. List another in Accounts, or delete a VM.", "quota");
    },

    find: async (key) => (await all()).find((info) => info.key === key),
    connect: held,
    list: async (labels) => (await all()).filter((info) => Object.entries(labels).every(([name, value]) => info.labels[name] === value)),

    async destroy(id) {
      const { address, key } = splitId(id);
      transport.close(address);
      try {
        await script(address, ifOurs(key, `${settleScript}\n${stopScript}\n${removeScript}`));
        deleted.add(id);
      } catch (error) {
        const away = error instanceof SandboxError && (error.code === "unavailable" || error.code === "auth");
        if (!away) throw error;
        // Taken off the list and out of reach, such as a machine that is no more: there is nothing left to do.
        if (!options.machines.includes(address)) return;
        throw fail(`${error.message} To delete this VM without removing ${folder} from the machine, take the machine off the list in Accounts first.`, error.code, id);
      }
    },

    async pause(id) {
      const { address, key } = splitId(id);
      transport.close(address);
      await script(address, ifOurs(key, `${settleScript}\n${stopScript}\n: > "$folder/asleep"`));
    },
    async resume(id) {
      await held(id);
      await script(splitId(id).address, 'rm -f "$folder/asleep"');
    },

    exec: (id, input) => on(id, (address) => sandbox.exec(address, { ...input, cwd: input.cwd === checkoutRoot ? workspace : input.cwd })),
    files: {
      writeCreatesParents: files.writeCreatesParents,
      writeSupportsMode: files.writeSupportsMode,
      read: (id, path) => on(id, (address) => files.read(address, path)),
      write: (id, path, data, options) => on(id, (address) => files.write(address, path, data, options)),
      stat: (id, path) => on(id, (address) => files.stat(address, path)),
      list: (id, path) => on(id, (address) => files.list(address, path)),
      mkdir: (id, path) => on(id, (address) => files.mkdir(address, path)),
      remove: (id, path, options) => on(id, (address) => files.remove(address, path, options)),
    },
    previewUrl: (id, port) => on(id, (address) => sandbox.previewUrl(address, port)),
    reverse: (id, remote, local) =>
      on(id, (address) => {
        if (!transport.reverse) throw fail("SSH cannot open a port on the machine", "unsupported", id);
        return transport.reverse(address, remote, local);
      }),
    native: () => ({}),
  };
}

/** Runs `body` only while the claim is the one of `key`. */
const ifOurs = (key: string, body: string) => `if [ -f "$claim" ] && grep -qF ${quote(`"key":${JSON.stringify(key)}`)} "$claim"; then\n${body}\nfi`;

/** Prints whether the VM is awake, asleep or not there, then its claim. */
const readScript = `if [ ! -f "$claim" ]; then echo none; exit 0; fi
if [ -e "$folder/asleep" ]; then echo asleep; else echo awake; fi
cat "$claim"`;

/**
 * Whether VM Bridge can use the machine, saying what to do when it cannot. It changes nothing: what needs root is for
 * the user to run.
 */
const checkScript = (ports: number[]) => `no() { echo "$1" >&2; exit 1; }
[ "$(uname -s)" = Linux ] || no "it runs $(uname -s), and VM Bridge needs Linux."
case "$(uname -m)" in x86_64|aarch64|arm64) ;; *) no "T3 does not run on its $(uname -m) CPU." ;; esac
case "\${SHELL:-}" in *fish|*csh) no "$(id -un) uses \${SHELL##*/} there. VM Bridge needs a user whose login shell is bash, zsh or sh." ;; esac
missing=""
for tool in bash curl git tar base64 pkill setsid timeout; do command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"; done
[ -z "$missing" ] || no "it has no$missing. On Ubuntu or Debian, run this there once: sudo apt-get install -y curl git tar coreutils procps util-linux"
if [ -e "$workspace" ]; then [ -d "$workspace" ] && [ -w "$workspace" ]; else [ -w "$(dirname "$workspace")" ]; fi ||
  no "$(id -un) cannot write to $workspace there. Run this there once: sudo mkdir -p $workspace && sudo chown $(id -un): $workspace"
[ ! -e "$folder" ] || no "it already has a $folder that is not from this VM Bridge, so it may be a VM already. Use another machine, or remove that folder if you are sure nothing uses it."
for port in ${ports.join(" ")}; do
  hex="$(printf ':%04X' "$port")"
  ! awk -v port="$hex" '$4 == "0A" && substr($2, length($2) - 4) == port { found = 1 } END { exit !found }' /proc/net/tcp /proc/net/tcp6 2>/dev/null ||
    no "something there already uses port $port, which VM Bridge needs."
done`;

/** After the machine restarted, the process numbers on record belong to others: forgets them, so none is stopped. */
const settleScript = `now="$(cat /proc/sys/kernel/random/boot_id) $(cut -d' ' -f22 /proc/1/stat 2>/dev/null || true)"
if [ "$(cat "$folder/boot" 2>/dev/null || true)" != "$now" ]; then
  rm -rf "$folder/procs"
  rm -f "$folder/opencode/server.pid" "$relay"
  printf %s "$now" > "$folder/boot"
fi`;

/** Takes the machine for a VM, in one step: the folder appears with its claim in it, or was there first. */
const claimScript = (key: string, text: string, ports: number[]) => `${ifOurs(key, "exit 0")}
[ ! -f "$claim" ] || exit ${heldExit}
${checkScript(ports)}
mkdir -p "$workspace"
new="$(mktemp -d "$folder-XXXXXX")"
trap 'rm -rf "$new"' EXIT
printf '%s\\n' ${quote(text)} > "$new/${claimFile}"
mv -T "$new" "$folder" 2>/dev/null || exit ${heldExit}
${settleScript}`;

/**
 * Stops T3, OpenCode and the dev server relay, each with what it started, and nothing else. A number on record that now
 * belongs to a program from outside VM Bridge's folder is left alone. No `--` before a group: dash's kill refuses it.
 */
const stopScript = `ours() { case "$1" in ''|*[!0-9]*|0|1) return 1 ;; esac; [ ! -e "/proc/$1" ] || tr '\\0' ' ' < "/proc/$1/cmdline" 2>/dev/null | grep -qF "$folder/"; }
stop() {
  ours "$1" && kill -0 "-$1" 2>/dev/null || return 0
  kill -TERM "-$1" || true
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25; do kill -0 "-$1" 2>/dev/null || return 0; sleep 0.2; done
  kill -KILL "-$1" || true
  sleep 0.2
  ! kill -0 "-$1" 2>/dev/null || { echo "process $1 there did not stop." >&2; exit 1; }
}
if [ -f "$folder/procs/t3/pid" ] && [ ! -e "$folder/procs/t3/exit" ]; then
  stop "$(cat "$folder/procs/t3/pid")"
  [ -e "$folder/procs/t3/exit" ] || printf 143 > "$folder/procs/t3/exit"
fi
stop "$(cat "$folder/opencode/server.pid" 2>/dev/null || true)"
rm -f "$folder/opencode/server.pid"
pid="$(cut -f1 "$relay" 2>/dev/null || true)"
if ours "$pid"; then kill -TERM "$pid" 2>/dev/null || true; fi
rm -f "$relay"`;

/**
 * Removes the folder, its claim only once the rest is gone, so a removal cut short can be done again. Another delete of
 * the same VM may be at it too.
 */
const removeScript = `find "$folder" -mindepth 1 -maxdepth 1 ! -name ${claimFile} -exec rm -rf {} + 2>/dev/null || true
if [ -n "$(find "$folder" -mindepth 1 -maxdepth 1 ! -name ${claimFile} 2>/dev/null || true)" ]; then
  echo "some files in $folder belong to another user there, so they could not be deleted. Run this there, then delete the VM again: sudo rm -rf $folder" >&2
  exit 1
fi
rm -rf "$folder"`;

export function sshMachineDriver(options: SshMachineOptions): Driver {
  const provider = sshMachines(options);
  return {
    ...sdkDriver({ id: "ssh", provider, sleep: "pause" }),
    reverse: provider.reverse,
    verify: provider.verify,
    machine: provider.machine,
    // The shared one connects first, which fails on a machine already let go of, or out of reach for good.
    destroy: provider.destroy,
  };
}

export const sshProvider: ProviderDefinition = {
  id: "ssh",
  label: "SSH",
  website: "https://vmbridge.ordinity.com/docs#providers",
  // Until it has passed a full `scripts/live.ts` run.
  experimental: true,
  existingMachines: true,
  staysOn: true,
  // A wake starts T3 again, and time awake costs nothing.
  idleMinutes: 30,
  machineCount: (values) => machineAddresses(values.machines).length,
  fields: [
    {
      key: "machines",
      label: "Linux machines",
      kind: "text",
      required: true,
      placeholder: "ubuntu@203.0.113.5, dev@build-box:2222",
      help: "Each VM uses one. Give VM Bridge a user of its own there: agents can do anything that user can.",
    },
  ],
  features: {
    sleep: "stop",
    keepsDisk: true,
    keepsMemory: false,
  },
  // VM Bridge does not size these VMs: each is the machine it runs on. Its vCPUs count as one until it reports its own.
  sizes: [{ id: "machine", label: "Your machine", vcpus: 1, memoryGb: 0 }],
  defaultSize: "machine",

  open(config) {
    const list = required(config, "machines", "The list of machines");
    const driver = sshMachineDriver({ machines: machineAddresses(list) });
    return {
      ...driver,
      async verify() {
        const unread = listed(list).find((text) => !parseMachine(text));
        if (unread) throw fail(`Write each machine as user@host or user@host:port, not "${unread}".`, "invalid_argument");
        await driver.verify();
      },
    };
  },
};
