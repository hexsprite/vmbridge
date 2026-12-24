import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import type { Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import type { AwsInstanceChoice, SelectOption, SpotCapacity } from "@vmbridge/contracts";
import { sleep } from "../runtime.ts";
import { checkoutRoot, openCodeDir, quote, root, t3DataDir } from "../vm/runtime.ts";
import { AwsError, awsApi, child, field, filters, items, numbered, onDemandPrice, type AwsKeys, type XmlNode } from "./aws-api.ts";
import { sdkDriver } from "./sdk.ts";
import { forgetHost, sshDir, sshFailed, sshKey, sshProblem, sshReason, sshSandbox, sshTransport, type SshTarget, type Transport } from "./ssh.ts";
import { noCapacity, required, type MachineInfo, type ProviderDefinition } from "./types.ts";

/**
 * AWS EC2 instances the user already has, picked in Accounts. VM Bridge never launches or terminates one: a new VM
 * claims a picked instance that no VM holds, by tagging it, and deleting the VM stops the instance and removes the tag.
 * Sleep stops the instance (disk kept, memory gone) and wake starts it, so T3 starts again on every wake, as on Vast.ai.
 *
 * Commands, files and ports go over SSH (see ssh.ts) to the instance's public address, as the SSH user from the
 * settings. VM Bridge hands the instance its own SSH key through EC2 Instance Connect before it signs in, and keeps it
 * in the user's authorized_keys after, so no key has to be pasted. T3, OpenCode and dev servers' previews go through
 * SSH tunnels, so only port 22 has to be open, and VM Bridge opens it itself to the computer it runs on and nothing
 * else, with a security group of its own (see `openSsh`). The user's own security groups are never changed.
 */

/** The tag VM Bridge marks the instances it holds with: the SDK key and labels, as JSON. */
const tagKey = "vmbridge";
const keyLabel = "sandbox-sdk-key";
/** How long an instance runs with no SSH connection before it stops itself, if VM Bridge goes away (see `idleScript`). */
const idleStopMinutes = 60;
/**
 * VM Bridge's own security group, one in each VPC it uses. Its only inbound rule lets the computer VM Bridge runs on
 * reach port 22, at that computer's address now, so a new address replaces the old one.
 */
const sshGroupName = "vmbridge-ssh";
/** AWS bills every public IPv4 address $0.005 an hour, attached or not (aws.amazon.com/vpc/pricing). */
const publicIpv4Hourly = 0.005;
const hoursPerMonth = 730;

/** The regions offered in the settings, first the default. */
export const awsRegions = [
  "us-east-1", "us-east-2", "us-west-1", "us-west-2", "ca-central-1", "sa-east-1",
  "eu-west-1", "eu-west-2", "eu-west-3", "eu-central-1", "eu-central-2", "eu-north-1", "eu-south-1", "eu-south-2",
  "ap-south-1", "ap-south-2", "ap-southeast-1", "ap-southeast-2", "ap-southeast-3", "ap-southeast-4",
  "ap-northeast-1", "ap-northeast-2", "ap-northeast-3", "ap-east-1", "me-south-1", "me-central-1", "il-central-1", "af-south-1",
];

/** The operating systems the Price List API names, by an instance's `platformDetails`. Windows is not offered. */
const priceListOs: Record<string, string> = {
  "Linux/UNIX": "Linux",
  "Red Hat Enterprise Linux": "RHEL",
  "SUSE Linux": "SUSE",
  "Ubuntu Pro": "Ubuntu Pro",
};

export interface Instance {
  id: string;
  name: string | null;
  type: string;
  state: string;
  zone: string;
  publicIp: string | null;
  ipv6: string | null;
  privateIp: string | null;
  /** Its SDK key and labels when VM Bridge holds it (see `tagKey`). */
  claim: Record<string, string> | null;
  spot: boolean;
  /** The spot request it was launched from, for spot instances. */
  spotRequest: string | null;
  /** As EC2 names it, such as "Linux/UNIX". */
  platform: string;
  arch: string | null;
  /** Its vCPUs, from its CPU options. */
  vcpus: number | null;
  /** When it last started. */
  launchedAt: number;
  vpcId: string | null;
  /** Its primary network interface, whose security groups decide who reaches it. */
  nic: { id: string; groups: { id: string; name: string }[] } | null;
}

/** The SDK key and labels in VM Bridge's tag, or null for one it did not write. */
export function parseClaim(value: string | undefined) {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return null;
  }
}

function vcpus(cpu: XmlNode | undefined) {
  const count = Number(field(cpu, "coreCount")) * Number(field(cpu, "threadsPerCore"));
  return Number.isFinite(count) && count > 0 ? count : null;
}

export function readInstance(node: XmlNode): Instance {
  const tags = Object.fromEntries(items(node, "tagSet").map((tag) => [field(tag, "key") ?? "", field(tag, "value") ?? ""]));
  const nics = items(node, "networkInterfaceSet");
  const ipv6 = nics.flatMap((nic) => items(nic, "ipv6AddressesSet").map((address) => field(address, "ipv6Address")))[0] ?? null;
  const primary = nics.find((nic) => field(child(nic, "attachment"), "deviceIndex") === "0");
  return {
    id: field(node, "instanceId") ?? "",
    name: tags.Name || null,
    type: field(node, "instanceType") ?? "",
    state: field(node.children.find((entry) => entry.name === "instanceState"), "name") ?? "",
    zone: field(node.children.find((entry) => entry.name === "placement"), "availabilityZone") ?? "",
    publicIp: field(node, "ipAddress"),
    ipv6,
    privateIp: field(node, "privateIpAddress"),
    claim: parseClaim(tags[tagKey]),
    spot: field(node, "instanceLifecycle") === "spot",
    spotRequest: field(node, "spotInstanceRequestId"),
    arch: field(node, "architecture"),
    vcpus: vcpus(node.children.find((entry) => entry.name === "cpuOptions")),
    platform: field(node, "platformDetails") ?? (field(node, "platform") === "windows" ? "Windows" : "Linux/UNIX"),
    launchedAt: Date.parse(field(node, "launchTime") ?? "") || 0,
    vpcId: field(node, "vpcId"),
    nic: primary
      ? {
          id: field(primary, "networkInterfaceId") ?? "",
          groups: items(primary, "groupSet").map((group) => ({ id: field(group, "groupId") ?? "", name: field(group, "groupName") ?? "" })),
        }
      : null,
  };
}

/** States an instance can be started from or used in. Terminated ones are gone for good. */
const usableStates = ["pending", "running", "stopping", "stopped"];
const usable = (instance: Instance) => usableStates.includes(instance.state) && instance.platform in priceListOs;

/** Why VM Bridge would not work well with an instance, for the picker. */
function choiceWarning(instance: Instance, oneTimeSpot: Set<string>) {
  if (instance.spotRequest && oneTimeSpot.has(instance.spotRequest)) return "AWS can't stop a one-time spot instance, so its VM could never sleep.";
  // A stopped instance has no public IP until it starts, so only a running one tells.
  if (instance.state === "running" && !instance.publicIp && !instance.ipv6) return "No public IP, so VM Bridge can reach it only from inside its network.";
  return null;
}

type Kept<T> = Map<string, { value: Promise<T>; until: number }>;

/** Keeps what `read` answers under `key` for `ttlMs`. A failure, such as a missing permission, is asked again next time. */
function kept<T>(store: Kept<T>, key: string, ttlMs: number, read: () => Promise<T>) {
  const now = Date.now();
  const cached = store.get(key);
  if (cached && cached.until > now) return cached.value;
  const value = read();
  store.set(key, { value, until: now + ttlMs });
  value.catch(() => store.delete(key));
  return value;
}

/** Prices change rarely, so each is kept a while: on-demand and disk prices for a day, spot prices for an hour. */
const prices: Kept<number | null> = new Map();
/** Spot placement scores, by account, region and instance type. AWS limits how many new ones an account asks for a day. */
const scores: Kept<Map<string, number>> = new Map();
const scoreTtlMs = 6 * 3_600_000;
/** Zone names by zone ID, by account and region: each account maps zone names to zones its own way. */
const zoneNames: Kept<Map<string, string>> = new Map();

/** Spot request states that mean AWS stops or terminates the instance in two minutes. */
const reclaimCodes = new Set(["marked-for-stop", "marked-for-termination", "instance-terminated-no-capacity"]);

export interface AwsOptions extends AwsKeys {
  /** The instance IDs VM Bridge may use, in the order picked. */
  instances: string[];
  /** The user VM Bridge signs in as. */
  user: string;
  /** For tests, given where to sign in, as SSH is. Default: SSH (ssh.ts). */
  transport?: (target: (id: string) => Promise<SshTarget>) => Transport;
  /** For tests. Default: VM Bridge's own key. */
  publicKey?: () => Promise<string>;
  /** For tests. Default: this computer's public IPv4 address, from AWS's checkip service. */
  ownAddress?: () => Promise<string>;
  /** For tests: how often to read an instance's state while waiting, and how long to wait. */
  timing?: Partial<typeof defaultTiming>;
}

const defaultTiming = {
  pollMs: 3_000,
  /** From a start until EC2 reports the instance running. */
  startMs: 5 * 60_000,
  /** From running until SSH lets VM Bridge in. */
  sshMs: 3 * 60_000,
  stopMs: 5 * 60_000,
};

export type AwsProvider = Provider<Record<string, never>, "pause"> & {
  /** Throws a readable error when the key is refused, or this computer cannot run SSH. */
  verify(): Promise<void>;
  reverse?: Transport["reverse"];
  /** The instances in the region, for the instance picker, with what it shows of each. */
  choices(): Promise<SelectOption[]>;
  machine(id: string): Promise<MachineInfo>;
  /** The instances among `ids` AWS marked to stop or terminate in two minutes, to take their spot capacity back. */
  reclaiming(ids: string[]): Promise<Set<string>>;
};

const fail = (message: string, code: ErrorCode, sandboxId?: string) => new SandboxError(message, { code, provider: "aws", sandboxId });

/**
 * Run as the SSH user on every start, before VM Bridge uses the instance. It keeps VM Bridge's key so later SSH
 * connections need no Instance Connect, makes the folders VM Bridge works in, and installs the tools its setup needs
 * if the image lacks any. `fresh` clears T3's and OpenCode's state a VM that held the instance before left behind,
 * so the new VM starts with none of its threads. Checkouts stay: a new VM reuses one of the same repository.
 */
export function bootScript(publicKey: string, fresh: boolean, idleStop: boolean) {
  return `set -e
key=${quote(publicKey)}
mkdir -p ~/.ssh && chmod 700 ~/.ssh
touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
grep -qxF "$key" ~/.ssh/authorized_keys || printf '%s\\n' "$key" >> ~/.ssh/authorized_keys
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@" 2>/dev/null; fi; }
# set -e lets a failure inside && pass, so each step that needs root says what to do itself.
needs_root() { echo "VM Bridge needs $1 on the instance, and $(id -un) has no passwordless sudo. Run this there once: $2" >&2; exit 1; }
if [ ! -d ${checkoutRoot} ] || [ ! -w ${checkoutRoot} ]; then
  { as_root mkdir -p ${checkoutRoot} && as_root chown "$(id -u):$(id -g)" ${checkoutRoot}; } || needs_root "a ${checkoutRoot} folder it can write to" "sudo mkdir -p ${checkoutRoot} && sudo chown $(id -un): ${checkoutRoot}"
fi
mkdir -p /tmp/.sandbox-sdk
${fresh ? `rm -rf ${quote(t3DataDir)} ${quote(`${root}/t3-home`)} ${quote(openCodeDir)}\n` : ""}missing=""
for tool in curl git pkill setsid timeout; do command -v "$tool" >/dev/null 2>&1 || missing=1; done
if [ -n "$missing" ]; then
  if command -v apt-get >/dev/null; then
    { as_root env DEBIAN_FRONTEND=noninteractive apt-get update -qq && as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl git procps util-linux coreutils >/dev/null; } ||
      needs_root "curl, git, pkill, setsid and timeout" "sudo apt-get install -y curl git procps util-linux coreutils"
  elif command -v dnf >/dev/null; then
    as_root dnf install -y -q git procps-ng util-linux coreutils >/dev/null || needs_root "git, pkill, setsid and timeout" "sudo dnf install -y git procps-ng util-linux coreutils"
  fi
fi
${clearGitLocks}
${idleStop ? idleScript : "true"}`;
}

/**
 * Removes the lock files a git command left in a checkout when the instance stopped under it, as when AWS takes a spot
 * instance back mid-turn: they would make every later git command there fail. Only while no git runs, and only locks
 * over a minute old, so none in use goes.
 */
export const clearGitLocks = `if command -v pgrep >/dev/null && ! pgrep -x git >/dev/null; then
  for git in ${checkoutRoot}/*/.git; do
    [ -d "$git" ] || continue
    find "$git" -maxdepth 6 -name '*.lock' -type f -mmin +1 -not -path '*/objects/*' -delete 2>/dev/null || true
  done
fi`;

/**
 * Stops the instance if VM Bridge goes away, as other providers' idle timers do: VM Bridge keeps an SSH connection
 * open to every VM it has awake, so an hour with none on port 22 means it is down. Only used where shutting down
 * stops the instance rather than terminating it.
 */
const idleScript = `cat > ~/.vmbridge-idle.sh <<'EOF'
#!/bin/bash
idle=0
while sleep 60; do
  if awk '$4 == "01" && $2 ~ /:0016$/ { found = 1 } END { exit !found }' /proc/net/tcp /proc/net/tcp6 2>/dev/null; then idle=0; else idle=$((idle + 1)); fi
  if [ "$idle" -ge ${idleStopMinutes} ]; then sudo -n shutdown -h now 2>/dev/null || shutdown -h now; exit 0; fi
done
EOF
pgrep -f '[v]mbridge-idle.sh' >/dev/null || setsid nohup bash ~/.vmbridge-idle.sh >/dev/null 2>&1 < /dev/null &`;

/** This computer's public IPv4 address, as AWS sees it. */
async function checkip() {
  const response = await fetch("https://checkip.amazonaws.com", { signal: AbortSignal.timeout(10_000) });
  const address = (await response.text()).trim();
  if (!response.ok || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) throw new Error("could not tell this computer's public address");
  return address;
}

export function aws(options: AwsOptions): AwsProvider {
  const api = awsApi(options);
  const { region, user } = options;
  const timing = { ...defaultTiming, ...options.timing };
  const dir = sshDir("aws");
  const publicKey = options.publicKey ?? (async () => (await sshKey(dir)).publicKey);

  async function describe(params: Record<string, string>, sandboxId?: string) {
    const found: Instance[] = [];
    let token: string | null = null;
    do {
      const answer = await api.ec2("DescribeInstances", { ...params, ...(token ? { NextToken: token } : {}) }, sandboxId);
      for (const reservation of items(answer, "reservationSet")) for (const node of items(reservation, "instancesSet")) found.push(readInstance(node));
      token = field(answer, "nextToken");
    } while (token);
    return found;
  }

  async function instance(id: string) {
    const [found] = await describe(filters({ "instance-id": [id] }), id);
    if (!found || !usableStates.includes(found.state)) throw fail("The AWS instance was terminated", "not_found", id);
    return found;
  }

  function info(instance: Instance): SandboxInfo {
    const { [keyLabel]: key, ...labels } = instance.claim ?? {};
    return { id: instance.id, key, labels, state: instance.state === "running" ? "running" : "paused", createdAt: instance.launchedAt };
  }

  /** Why the last Instance Connect key hand-over failed, by instance, for the SSH error. */
  const keyProblems = new Map<string, string>();
  /** Why opening port 22 to this computer last failed, by instance, for the SSH error. */
  const accessProblems = new Map<string, string>();
  /** The address port 22 is open to on each instance, so every SSH retry does not ask AWS again. */
  const opened = new Map<string, string>();

  /** This computer's address, read again after a minute, as a laptop moves between networks. */
  let address: { value: Promise<string>; until: number } | null = null;
  function ownAddress() {
    if (!address || address.until < Date.now()) {
      const value = (options.ownAddress ?? checkip)();
      address = { value, until: Date.now() + 60_000 };
      value.catch(() => (address = null));
    }
    return address.value;
  }

  /** VM Bridge's security group in the VPC, made the first time. */
  async function sshGroup(vpcId: string) {
    const find = async () => items(await api.ec2("DescribeSecurityGroups", filters({ "group-name": [sshGroupName], "vpc-id": [vpcId] })), "securityGroupInfo")[0];
    const found = await find();
    if (found) return found;
    await api
      .ec2("CreateSecurityGroup", { GroupName: sshGroupName, GroupDescription: "Lets VM Bridge reach port 22 from the computer it runs on", VpcId: vpcId })
      .catch((error: unknown) => {
        // Made meanwhile, for another instance in the same VPC.
        if (!(error instanceof AwsError && error.awsCode === "InvalidGroup.Duplicate")) throw error;
      });
    const made = await find();
    if (!made) throw new Error(`the ${sshGroupName} security group was made but not found`);
    return made;
  }

  /** Leaves the group one inbound rule, port 22 from `cidr`: older addresses of this computer, and anything else, go. */
  async function allowOnly(group: XmlNode, cidr: string) {
    const GroupId = field(group, "groupId") ?? "";
    let present = false;
    for (const permission of items(group, "ipPermissions")) {
      const protocol = field(permission, "ipProtocol") ?? "";
      const from = field(permission, "fromPort");
      const to = field(permission, "toPort");
      const rule = {
        GroupId,
        "IpPermissions.1.IpProtocol": protocol,
        ...(from !== null ? { "IpPermissions.1.FromPort": from } : {}),
        ...(to !== null ? { "IpPermissions.1.ToPort": to } : {}),
      };
      for (const range of items(permission, "ipRanges")) {
        const value = field(range, "cidrIp") ?? "";
        if (protocol === "tcp" && from === "22" && to === "22" && value === cidr) present = true;
        else await api.ec2("RevokeSecurityGroupIngress", { ...rule, "IpPermissions.1.IpRanges.1.CidrIp": value });
      }
      for (const range of items(permission, "ipv6Ranges")) {
        await api.ec2("RevokeSecurityGroupIngress", { ...rule, "IpPermissions.1.Ipv6Ranges.1.CidrIpv6": field(range, "cidrIpv6") ?? "" });
      }
    }
    if (present) return;
    await api
      .ec2("AuthorizeSecurityGroupIngress", {
        GroupId,
        "IpPermissions.1.IpProtocol": "tcp",
        "IpPermissions.1.FromPort": "22",
        "IpPermissions.1.ToPort": "22",
        "IpPermissions.1.IpRanges.1.CidrIp": cidr,
        "IpPermissions.1.IpRanges.1.Description": "VM Bridge",
      })
      .catch((error: unknown) => {
        if (!(error instanceof AwsError && error.awsCode === "InvalidPermission.Duplicate")) throw error;
      });
  }

  /**
   * Opens port 22 on the instance to this computer only: VM Bridge's security group allows this computer's address
   * now and nothing else, and is added to the instance's own groups, which stay as they are.
   */
  async function openSsh(current: Instance) {
    const here = await ownAddress();
    if (opened.get(current.id) === here || !current.vpcId || !current.nic) return;
    const group = await sshGroup(current.vpcId);
    await allowOnly(group, `${here}/32`);
    const groupId = field(group, "groupId") ?? "";
    const groups = current.nic.groups.map((entry) => entry.id);
    if (!groups.includes(groupId)) {
      await api.ec2("ModifyNetworkInterfaceAttribute", { NetworkInterfaceId: current.nic.id, ...numbered("SecurityGroupId", [...groups, groupId]) }, current.id);
    }
    opened.set(current.id, here);
  }

  /**
   * Opens port 22 again for a reconnect, reading this computer's address afresh: a laptop that moved to another network
   * drops its SSH connections, and the old address would keep the new ones out.
   */
  async function reopenSsh(current: Instance) {
    if (!current.publicIp) return;
    address = null;
    try {
      await openSsh(current);
      accessProblems.delete(current.id);
    } catch (error) {
      accessProblems.set(current.id, error instanceof Error ? error.message : String(error));
    }
  }

  /** Takes VM Bridge's security group off an instance given back, unless it is the only one, which AWS requires. */
  async function closeSsh(current: Instance) {
    opened.delete(current.id);
    const groups = current.nic?.groups ?? [];
    const kept = groups.filter((entry) => entry.name !== sshGroupName);
    if (!current.nic || kept.length === groups.length || !kept.length) return;
    await api.ec2("ModifyNetworkInterfaceAttribute", { NetworkInterfaceId: current.nic.id, ...numbered("SecurityGroupId", kept.map((entry) => entry.id)) }, current.id);
  }
  const targets = new Map<string, Promise<SshTarget>>();
  /** Read once per start: a stopped instance gets a new public address when it starts. */
  function target(id: string) {
    let known = targets.get(id);
    if (!known) {
      known = (async () => {
        const current = await instance(id);
        const host = current.publicIp ?? current.ipv6 ?? current.privateIp;
        if (current.state !== "running" || !host) throw fail("The AWS instance has no address yet", "unavailable", id);
        if (host === current.publicIp) {
          try {
            await openSsh(current);
            accessProblems.delete(id);
          } catch (error) {
            accessProblems.set(id, error instanceof Error ? error.message : String(error));
          }
        }
        // The key works for 60 seconds, enough to sign in. The boot script then keeps it, so later connections need none.
        try {
          await api.sendSshKey(id, user, await publicKey());
          keyProblems.delete(id);
        } catch (error) {
          keyProblems.set(id, error instanceof Error ? error.message : String(error));
        }
        return { host, port: 22, user };
      })();
      targets.set(id, known);
      known.catch(() => targets.delete(id));
    }
    return known;
  }

  const transport = options.transport?.(target) ?? sshTransport(target, () => sshKey(dir), dir);
  const sandbox = sshSandbox({ transport, fail, machine: "the AWS instance" });

  /** Waits until SSH lets VM Bridge in, reading the address and handing over the key again on every try. */
  async function untilSsh(id: string) {
    const deadline = Date.now() + timing.sshMs;
    for (;;) {
      targets.delete(id);
      transport.close(id);
      const result = await transport.run(id, "true", { timeoutMs: 30_000 }).catch((error: unknown) => ({ exitCode: sshFailed, stdout: new Uint8Array(), stderr: error instanceof Error ? error.message : "" }));
      if (result.exitCode === 0) return;
      if (Date.now() > deadline) {
        const keyProblem = keyProblems.get(id);
        const accessProblem = accessProblems.get(id);
        const access = accessProblem
          ? `Opening port 22 to this computer failed: ${accessProblem}. `
          : "Check that no firewall on the instance or network ACL blocks port 22. ";
        throw fail(
          `VM Bridge could not sign in to the AWS instance over SSH as ${user}${sshReason(result.stderr)}. ${access}` +
            `Check that the SSH user is right, and that it has EC2 Instance Connect (Ubuntu and Amazon Linux do)${keyProblem ? `, which failed: ${keyProblem}` : ""}. ` +
            `Or add this key to ~/.ssh/authorized_keys there: ${await publicKey()}`,
          "unavailable",
          id,
        );
      }
      await sleep(timing.pollMs);
    }
  }

  /** Whether shutting the instance down from inside stops it, so the idle safety net may. Spot instances are left alone. */
  async function stopsOnShutdown(current: Instance) {
    if (current.spot) return false;
    const answer = await api.ec2("DescribeInstanceAttribute", { InstanceId: current.id, Attribute: "instanceInitiatedShutdownBehavior" }, current.id).catch(() => null);
    return field(answer?.children.find((entry) => entry.name === "instanceInitiatedShutdownBehavior"), "value") === "stop";
  }

  /** Starts the instance if it is not running, waits for SSH, and runs the boot script. */
  /**
   * The start each instance last ran the boot script on, here, by its launch time, which EC2 moves on every start. One
   * already running when VM Bridge connects, such as after a failed setup, a restart of VM Bridge or a start from the
   * AWS console, is only connected to, not resumed, so `connect` boots it then. So is one that stopped and started again
   * without VM Bridge, as a spot instance AWS took back and started again does: its public address changed too.
   */
  const booted = new Map<string, number>();
  async function boot(current: Instance, fresh = false) {
    await untilSsh(current.id);
    await sandbox.raw(current.id, bootScript(await publicKey(), fresh, await stopsOnShutdown(current)));
    booted.set(current.id, current.launchedAt);
  }

  async function start(id: string, fresh = false) {
    const deadline = Date.now() + timing.startMs;
    let current = await instance(id);
    while (current.state !== "running") {
      if (current.state === "stopped") {
        await api.ec2("StartInstances", numbered("InstanceId", [id]), id).catch((error: unknown) => {
          if (!(error instanceof AwsError)) throw error;
          // Started meanwhile, by someone else or a retry.
          if (error.awsCode === "IncorrectInstanceState") return;
          if (error.awsCode === "InsufficientInstanceCapacity") throw noCapacity("AWS has no capacity for this instance right now.", "aws", id);
          // A spot instance AWS stopped to take its capacity back: only AWS can start it, once it has capacity again.
          if (error.awsCode === "IncorrectSpotRequestState") throw noCapacity("AWS stopped this spot instance to take its capacity back and starts it again once it has some.", "aws", id, true);
          throw error;
        });
      }
      if (Date.now() > deadline) throw fail(`The AWS instance did not start in time (it is ${current.state})`, "timeout", id);
      await sleep(timing.pollMs);
      current = await instance(id);
    }
    await boot(current, fresh);
  }

  async function stop(id: string) {
    booted.delete(id);
    transport.close(id);
    targets.delete(id);
    const current = await instance(id);
    if (current.state === "stopped") return;
    if (current.state !== "stopping") await api.ec2("StopInstances", numbered("InstanceId", [id]), id);
    const deadline = Date.now() + timing.stopMs;
    while (Date.now() < deadline && (await instance(id)).state !== "stopped") await sleep(timing.pollMs);
  }

  /** Gives an instance back: stops it unless told not to, and removes VM Bridge's tag. It is never terminated. */
  async function release(id: string, stopIt = true) {
    booted.delete(id);
    transport.close(id);
    targets.delete(id);
    let current: Instance;
    try {
      current = await instance(id);
    } catch (error) {
      if (error instanceof SandboxError && error.code === "not_found") return;
      throw error;
    }
    if (stopIt && (current.state === "running" || current.state === "pending")) {
      await api.ec2("StopInstances", numbered("InstanceId", [id]), id).catch((error: unknown) => {
        if (!(error instanceof AwsError && error.awsCode === "IncorrectInstanceState")) throw error;
      });
    }
    // Port 22 closes to this computer too. A failure leaves only this computer let in, so the release goes on.
    await closeSsh(current).catch(() => {});
    await api.ec2("DeleteTags", { ...numbered("ResourceId", [id]), "Tag.1.Key": tagKey }, id);
    forgetHost(id, dir);
  }

  /** Claims run one at a time here, so two new VMs never pick the same instance. */
  let claiming: Promise<unknown> = Promise.resolve();
  function claim(key: string, labels: Record<string, string>) {
    const run = claiming.then(async () => {
      if (!options.instances.length) throw fail("Pick the AWS instances VM Bridge may use, in Accounts.", "invalid_argument");
      const found = await describe(filters({ "instance-id": options.instances }));
      const held = found.find((entry) => entry.claim?.[keyLabel] === key);
      if (held) return { instance: held, fresh: false };
      const free = options.instances.map((id) => found.find((entry) => entry.id === id)).find((entry) => entry && usable(entry) && !entry.claim);
      if (!free) {
        throw fail("Every AWS instance you picked is in use by a VM, terminated, or runs Windows. Pick more instances in Accounts, or delete a VM.", "quota");
      }
      const value = JSON.stringify({ ...labels, [keyLabel]: key });
      await api.ec2("CreateTags", { ...numbered("ResourceId", [free.id]), "Tag.1.Key": tagKey, "Tag.1.Value": value }, free.id);
      return { instance: free, fresh: true };
    });
    claiming = run.catch(() => {});
    return run;
  }

  async function create(input: Parameters<AwsProvider["create"]>[0]): Promise<SandboxInfo> {
    if (input.from !== undefined) throw fail("AWS snapshots are not supported here", "unsupported");
    if (Object.keys(input.env ?? {}).length > 0) throw fail("AWS sets no environment at create here", "unsupported");
    if (!input.key) throw fail("An AWS VM needs a key to claim an instance", "invalid_argument");
    const { instance: claimed, fresh } = await claim(input.key, input.labels);
    try {
      await start(claimed.id, fresh);
      return info(await instance(claimed.id));
    } catch (error) {
      // An instance that was running before VM Bridge claimed it is left running.
      await release(claimed.id, claimed.state !== "running").catch(() => {});
      throw error;
    }
  }

  const onDemandHourly = (instance: Instance) => {
    const os = priceListOs[instance.platform];
    if (!os) return Promise.resolve(null);
    return kept(prices, `ondemand:${region}:${instance.type}:${os}`, 24 * 3_600_000, async () =>
      onDemandPrice(
        (
          await api.products({
            regionCode: region,
            instanceType: instance.type,
            operatingSystem: os,
            tenancy: "Shared",
            preInstalledSw: "NA",
            capacitystatus: "Used",
            licenseModel: "No License required",
          })
        ).PriceList,
      ),
    );
  };

  /** The spot price now for the instance's type in its zone, which is what a spot instance pays while it runs. */
  const spotHourly = (instance: Instance) =>
    kept(prices, `spot:${instance.zone}:${instance.type}:${instance.platform}`, 3_600_000, async () => {
      const answer = await api.ec2("DescribeSpotPriceHistory", {
        "InstanceType.1": instance.type,
        "ProductDescription.1": instance.platform,
        AvailabilityZone: instance.zone,
        StartTime: new Date().toISOString(),
      });
      const price = Number(field(items(answer, "spotPriceHistorySet")[0], "spotPrice"));
      return Number.isFinite(price) && price > 0 ? price : null;
    });

  const zones = () =>
    kept(zoneNames, `${options.accessKeyId}:${region}`, 24 * 3_600_000, async () => {
      const answer = await api.ec2("DescribeAvailabilityZones");
      return new Map(items(answer, "availabilityZoneInfo").map((zone) => [field(zone, "zoneId") ?? "", field(zone, "zoneName") ?? ""]));
    });

  /** AWS's spot placement score, 1 to 10, for one instance of `type` in each zone of the region, by zone name. */
  const placementScores = (type: string) =>
    kept(scores, `${options.accessKeyId}:${region}:${type}`, scoreTtlMs, async () => {
      const [answer, names] = await Promise.all([
        api.ec2("GetSpotPlacementScores", { "InstanceType.1": type, TargetCapacity: "1", SingleAvailabilityZone: "true", "RegionName.1": region }),
        zones(),
      ]);
      const byZone = new Map<string, number>();
      for (const entry of items(answer, "spotPlacementScoreSet")) {
        const zone = names.get(field(entry, "availabilityZoneId") ?? "");
        const score = Number(field(entry, "score"));
        if (zone && score > 0) byZone.set(zone, score);
      }
      return byZone;
    });

  /** How AWS rates its spot capacity for a spot instance's type in its zone, beside the region's best zone. */
  async function spotCapacity(instance: Instance): Promise<SpotCapacity | null> {
    if (!instance.spot) return null;
    const byZone = await placementScores(instance.type);
    const score = byZone.get(instance.zone);
    if (score === undefined) return null;
    let best = { zone: instance.zone, score };
    for (const [zone, value] of byZone) if (value > best.score) best = { zone, score: value };
    return { zone: instance.zone, score, best };
  }

  /** Per hour for the instance's disks, from their sizes and the region's price per GB-month of each volume type. */
  async function diskHourly(id: string) {
    const answer = await api.ec2("DescribeVolumes", filters({ "attachment.instance-id": [id] }), id);
    let total = 0;
    for (const volume of items(answer, "volumeSet")) {
      const type = field(volume, "volumeType") ?? "gp3";
      const gbMonth = await kept(prices, `disk:${region}:${type}`, 24 * 3_600_000, async () =>
        onDemandPrice((await api.products({ regionCode: region, productFamily: "Storage", volumeApiName: type })).PriceList),
      );
      if (gbMonth === null) return null;
      total += (Number(field(volume, "size")) * gbMonth) / hoursPerMonth;
    }
    return total;
  }

  /** vCPUs and memory of each instance type. */
  async function instanceTypes(types: string[]) {
    const answer = await api.ec2("DescribeInstanceTypes", numbered("InstanceType", types));
    return new Map(
      items(answer, "instanceTypeSet").map((entry) => {
        const vcpus = Number(field(child(entry, "vCpuInfo"), "defaultVCpus"));
        const memoryMib = Number(field(child(entry, "memoryInfo"), "sizeInMiB"));
        return [field(entry, "instanceType") ?? "", { vcpus: vcpus > 0 ? vcpus : null, memoryGib: memoryMib > 0 ? memoryMib / 1024 : null }];
      }),
    );
  }

  /** GiB of disk attached to each instance. */
  async function attachedDisks(ids: string[]) {
    const answer = await api.ec2("DescribeVolumes", filters({ "attachment.instance-id": ids }));
    const sizes = new Map<string, number>();
    for (const volume of items(answer, "volumeSet")) {
      const owner = field(items(volume, "attachmentSet")[0], "instanceId");
      if (owner) sizes.set(owner, (sizes.get(owner) ?? 0) + Number(field(volume, "size") ?? 0));
    }
    return sizes;
  }

  /** The spot requests among `ids` that are one-time: AWS cannot stop their instances, only terminate them. */
  async function oneTimeSpot(ids: string[]) {
    if (!ids.length) return new Set<string>();
    const answer = await api.ec2("DescribeSpotInstanceRequests", numbered("SpotInstanceRequestId", ids));
    return new Set(items(answer, "spotInstanceRequestSet").filter((entry) => field(entry, "type") === "one-time").map((entry) => field(entry, "spotInstanceRequestId") ?? ""));
  }

  return {
    name: "aws",
    reverse: transport.reverse,
    keyMode: "best-effort",
    capabilities: new Set(["pause"] as const),

    async verify() {
      const problem = sshProblem("AWS");
      if (problem) throw fail(problem, "unsupported");
      await api.ec2("DescribeInstances", { MaxResults: "5" });
    },

    async choices() {
      const found = (await describe(filters({ "instance-state-name": usableStates }))).filter(usable);
      if (!found.length) return [];
      // Details beyond DescribeInstances. Each is left out when the key may not read it, rather than failing the list.
      const [types, disks, oneTime] = await Promise.all([
        instanceTypes([...new Set(found.map((entry) => entry.type))]).catch(() => new Map<string, { vcpus: number | null; memoryGib: number | null }>()),
        attachedDisks(found.map((entry) => entry.id)).catch(() => new Map<string, number>()),
        oneTimeSpot(found.flatMap((entry) => (entry.spotRequest ? [entry.spotRequest] : []))).catch(() => new Set<string>()),
      ]);
      const choices = await Promise.all(
        found.map(async (entry): Promise<SelectOption> => {
          const instance: AwsInstanceChoice = {
            name: entry.name,
            type: entry.type,
            vcpus: types.get(entry.type)?.vcpus ?? entry.vcpus,
            memoryGib: types.get(entry.type)?.memoryGib ?? null,
            arch: entry.arch,
            state: entry.state,
            zone: entry.zone,
            publicIp: entry.publicIp,
            privateIp: entry.privateIp,
            ipv6: entry.ipv6,
            diskGib: disks.get(entry.id) ?? null,
            hourly: entry.spot ? null : await onDemandHourly(entry).catch(() => null),
            spot: entry.spot,
            inUse: entry.claim !== null,
            runningSince: entry.state === "running" ? entry.launchedAt || null : null,
            warning: choiceWarning(entry, oneTime),
            capacity: await spotCapacity(entry).catch(() => null),
          };
          return { value: entry.id, label: entry.name ?? entry.id, instance };
        }),
      );
      return choices.sort((a, b) => a.label.localeCompare(b.label));
    },

    async machine(id) {
      const current = await instance(id);
      const [compute, disk, capacity] = await Promise.all([
        (current.spot ? spotHourly(current) : onDemandHourly(current)).catch(() => null),
        diskHourly(id).catch(() => null),
        spotCapacity(current).catch(() => null),
      ]);
      return {
        name: current.name,
        machine: `${current.type}, ${current.spot ? "spot" : "on-demand"}`,
        runningHourly: compute === null ? null : compute + (disk ?? 0) + (current.publicIp ? publicIpv4Hourly : 0),
        asleepHourly: disk,
        spotCapacity: capacity,
      };
    },

    async reclaiming(ids) {
      if (!ids.length) return new Set<string>();
      const answer = await api.ec2("DescribeSpotInstanceRequests", filters({ "instance-id": ids }));
      return new Set(
        items(answer, "spotInstanceRequestSet")
          .filter((entry) => reclaimCodes.has(field(child(entry, "status"), "code") ?? ""))
          .map((entry) => field(entry, "instanceId") ?? ""),
      );
    },

    create,

    find: async (key) => {
      const [found] = (await describe(filters({ "tag-key": [tagKey], "instance-state-name": usableStates }))).filter((entry) => entry.claim?.[keyLabel] === key);
      return found && info(found);
    },

    connect: async (id) => {
      const current = await instance(id);
      if (current.state === "running") {
        // `boot` reads the address again, and connections to the old one are closed.
        if (booted.get(id) !== current.launchedAt) await boot(current);
        else await reopenSsh(current);
      }
      return info(current);
    },

    list: async (labels) =>
      (await describe(filters({ "tag-key": [tagKey], "instance-state-name": usableStates })))
        .filter((entry) => entry.claim && keyLabel in entry.claim && Object.entries(labels).every(([name, value]) => entry.claim?.[name] === value))
        .map(info),

    destroy: (id) => release(id),
    exec: sandbox.exec,
    files: sandbox.files,
    previewUrl: sandbox.previewUrl,
    native: () => ({}),

    pause: stop,
    resume: (id) => start(id),
  };
}

/** Instance IDs from the saved setting, in order, without repeats. */
export const pickedInstances = (value: string | undefined) => [...new Set((value ?? "").split(",").map((id) => id.trim()).filter(Boolean))];

export const awsProvider: ProviderDefinition = {
  id: "aws",
  label: "AWS",
  website: "https://aws.amazon.com/ec2",
  page: (id, { region }) => `https://${region}.console.aws.amazon.com/ec2/home?region=${region}#InstanceDetails:instanceId=${id}`,
  experimental: true,
  existingMachines: true,
  machineCount: (values) => pickedInstances(values.instances).length,
  fields: [
    { key: "accessKeyId", label: "Access key ID", kind: "secret", required: true, placeholder: "AKIA..." },
    { key: "secretAccessKey", label: "Secret access key", kind: "secret", required: true },
    { key: "region", label: "Region", kind: "select", required: true, options: awsRegions.map((value) => ({ value, label: value })) },
    {
      key: "instances",
      label: "Instances",
      kind: "select",
      multiple: true,
      required: true,
      help: "VM Bridge starts and stops these, and never terminates them. Each VM uses one. VM Bridge opens SSH on them to this computer only.",
    },
    { key: "sshUser", label: "SSH user", kind: "text", required: false, placeholder: "ubuntu", help: "ec2-user on Amazon Linux." },
  ],
  features: {
    // A stopped instance keeps its disk. Memory and processes go, and T3 starts again on wake.
    sleep: "stop",
    keepsDisk: true,
    keepsMemory: false,
  },
  // VM Bridge does not size AWS VMs: each is the instance it claims. Its vCPUs count as one until it reports its own.
  sizes: [{ id: "instance", label: "Your instance", vcpus: 1, memoryGb: 0 }],
  defaultSize: "instance",

  open(config) {
    const provider = aws({
      accessKeyId: required(config, "accessKeyId", "AWS access key ID"),
      secretAccessKey: required(config, "secretAccessKey", "AWS secret access key"),
      region: config.values.region || awsRegions[0]!,
      instances: pickedInstances(config.values.instances),
      user: config.values.sshUser || "ubuntu",
    });
    return {
      ...sdkDriver({ id: "aws", provider, sleep: "pause" }),
      reverse: provider.reverse,
      verify: provider.verify,
      options: async (name) => (name === "instances" ? provider.choices() : []),
      machine: provider.machine,
      reclaiming: provider.reclaiming,
    };
  },
};
