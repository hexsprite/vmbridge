import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { awsApi, onDemandPrice, parseXml } from "../src/providers/aws-api.ts";
import { aws, bootScript } from "../src/providers/aws.ts";
import { sdkDriver } from "../src/providers/sdk.ts";
import { isNoCapacity, isTakenBack } from "../src/providers/types.ts";
import { providerEnabled, sizeOf } from "../src/providers/index.ts";
import type { SshTarget, Transport } from "../src/providers/ssh.ts";

interface FakeInstance {
  id: string;
  state: string;
  type?: string;
  platform?: string;
  spot?: boolean;
  /** The type of the spot request it came from. */
  spotRequest?: "one-time" | "persistent";
  /** Its spot request's status code. Default: fulfilled. */
  spotStatus?: string;
  publicIp?: string;
  /** When it last started, which EC2 moves on every start. */
  launchTime?: string;
  /** The security groups on its primary network interface. Default: its own group, "sg-own". */
  groups?: string[];
  tags: Record<string, string>;
}

interface FakeGroup {
  name: string;
  vpc: string;
  /** Inbound rules, as protocol, ports and range. */
  rules: { protocol: string; from: string; to: string; cidr: string }[];
}

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function instanceXml(instance: FakeInstance) {
  const tags = Object.entries(instance.tags).map(([key, value]) => `<item><key>${xml(key)}</key><value>${xml(value)}</value></item>`);
  return `<item>
    <instanceId>${instance.id}</instanceId>
    <instanceType>${instance.type ?? "t3.large"}</instanceType>
    <instanceState><code>16</code><name>${instance.state}</name></instanceState>
    <placement><availabilityZone>us-east-1a</availabilityZone></placement>
    ${instance.publicIp ? `<ipAddress>${instance.publicIp}</ipAddress>` : ""}
    <privateIpAddress>10.0.0.5</privateIpAddress>
    <platformDetails>${instance.platform ?? "Linux/UNIX"}</platformDetails>
    ${instance.spot ? "<instanceLifecycle>spot</instanceLifecycle>" : ""}
    ${instance.spotRequest ? `<spotInstanceRequestId>sir-${instance.id}</spotInstanceRequestId>` : ""}
    <architecture>arm64</architecture>
    <cpuOptions><coreCount>2</coreCount><threadsPerCore>1</threadsPerCore></cpuOptions>
    <launchTime>${instance.launchTime ?? "2026-12-01T10:00:00.000Z"}</launchTime>
    <vpcId>vpc-1</vpcId>
    <networkInterfaceSet><item>
      <networkInterfaceId>eni-${instance.id}</networkInterfaceId>
      <attachment><deviceIndex>0</deviceIndex></attachment>
      <groupSet>${(instance.groups ?? ["sg-own"]).map((id) => `<item><groupId>${id}</groupId><groupName>${id === "sg-vmbridge" ? "vmbridge-ssh" : "default"}</groupName></item>`).join("")}</groupSet>
    </item></networkInterfaceSet>
    <tagSet>${tags.join("")}</tagSet>
  </item>`;
}

const awsError = (code: string) => new Response(`<Response><Errors><Error><Code>${code}</Code><Message>${code}</Message></Error></Errors></Response>`, { status: 400 });

/**
 * A fake EC2 and Price List API over `instances` and security `groups`. Started instances run on the next read,
 * stopped ones stop. Actions in `refused` fail as AWS does without the permission.
 */
function fakeAws(instances: FakeInstance[], groups = new Map<string, FakeGroup>(), refused: string[] = []) {
  const actions: { action: string; params: URLSearchParams }[] = [];
  /** The error code StartInstances fails with, such as when AWS has no capacity. */
  const control = { startError: null as string | null };
  const fetch = async (request: Request) => {
    const host = new URL(request.url).host;
    const body = await request.text();
    if (host.startsWith("api.pricing")) {
      const { Filters } = JSON.parse(body) as { Filters: { Field: string; Value: string }[] };
      const storage = Filters.some((filter) => filter.Field === "productFamily");
      const price = storage ? "0.08" : "0.0832";
      const product = { terms: { OnDemand: { a: { priceDimensions: { b: { pricePerUnit: { USD: price } } } } } } };
      return Response.json({ PriceList: [JSON.stringify(product)] });
    }
    const params = new URLSearchParams(body);
    const action = params.get("Action") ?? "";
    actions.push({ action, params });
    const ids = [...params].filter(([key]) => key.startsWith("InstanceId.") || key.startsWith("ResourceId.")).map(([, value]) => value);
    const byId = (id: string) => instances.find((entry) => entry.id === id)!;
    const filters = new Map<string, string[]>();
    for (const [key, value] of params) {
      const match = /^Filter\.(\d+)\.Name$/.exec(key);
      if (match) filters.set(value, [...params].filter(([name]) => name.startsWith(`Filter.${match[1]}.Value.`)).map(([, entry]) => entry));
    }
    if (refused.includes(action)) return awsError("UnauthorizedOperation");
    const rule = () => ({
      protocol: params.get("IpPermissions.1.IpProtocol")!,
      from: params.get("IpPermissions.1.FromPort")!,
      to: params.get("IpPermissions.1.ToPort")!,
      cidr: params.get("IpPermissions.1.IpRanges.1.CidrIp") ?? params.get("IpPermissions.1.Ipv6Ranges.1.CidrIpv6")!,
    });
    const same = (a: FakeGroup["rules"][number], b: FakeGroup["rules"][number]) => a.protocol === b.protocol && a.from === b.from && a.to === b.to && a.cidr === b.cidr;
    if (action === "DescribeSecurityGroups") {
      const shown = [...groups].filter(([, group]) => filters.get("group-name")!.includes(group.name) && filters.get("vpc-id")!.includes(group.vpc));
      const permissions = (group: FakeGroup) =>
        group.rules.map(({ protocol, from, to, cidr }) => {
          const range = cidr.includes(":") ? `<ipv6Ranges><item><cidrIpv6>${cidr}</cidrIpv6></item></ipv6Ranges>` : `<ipRanges><item><cidrIp>${cidr}</cidrIp></item></ipRanges>`;
          return `<item><ipProtocol>${protocol}</ipProtocol><fromPort>${from}</fromPort><toPort>${to}</toPort>${range}</item>`;
        });
      const answer = shown.map(([id, group]) => `<item><groupId>${id}</groupId><groupName>${group.name}</groupName><ipPermissions>${permissions(group).join("")}</ipPermissions></item>`);
      return new Response(`<R><securityGroupInfo>${answer.join("")}</securityGroupInfo></R>`);
    }
    if (action === "CreateSecurityGroup") {
      if (groups.has("sg-vmbridge")) return awsError("InvalidGroup.Duplicate");
      groups.set("sg-vmbridge", { name: params.get("GroupName")!, vpc: params.get("VpcId")!, rules: [] });
      return new Response("<R><groupId>sg-vmbridge</groupId></R>");
    }
    if (action === "AuthorizeSecurityGroupIngress") {
      const group = groups.get(params.get("GroupId")!)!;
      if (group.rules.some((entry) => same(entry, rule()))) return awsError("InvalidPermission.Duplicate");
      group.rules.push(rule());
    }
    if (action === "RevokeSecurityGroupIngress") {
      const group = groups.get(params.get("GroupId")!)!;
      group.rules = group.rules.filter((entry) => !same(entry, rule()));
    }
    if (action === "ModifyNetworkInterfaceAttribute") {
      const instance = instances.find((entry) => `eni-${entry.id}` === params.get("NetworkInterfaceId"))!;
      instance.groups = [...params].filter(([key]) => key.startsWith("SecurityGroupId.")).map(([, id]) => id);
    }
    if (action === "DescribeInstances") {
      const shown = instances.filter(
        (entry) =>
          (!filters.has("instance-id") || filters.get("instance-id")!.includes(entry.id)) &&
          (!filters.has("tag-key") || filters.get("tag-key")!.some((key) => key in entry.tags)) &&
          (!filters.has("instance-state-name") || filters.get("instance-state-name")!.includes(entry.state)),
      );
      const answer = `<DescribeInstancesResponse><reservationSet><item><instancesSet>${shown.map(instanceXml).join("")}</instancesSet></item></reservationSet></DescribeInstancesResponse>`;
      // Transitions finish between reads.
      for (const entry of instances) {
        if (entry.state === "pending") entry.state = "running";
        if (entry.state === "stopping") entry.state = "stopped";
      }
      return new Response(answer);
    }
    if (action === "StartInstances" && control.startError) return awsError(control.startError);
    if (action === "StartInstances") for (const id of ids) byId(id).state = "pending";
    if (action === "StopInstances") for (const id of ids) byId(id).state = "stopping";
    if (action === "CreateTags") for (const id of ids) byId(id).tags[params.get("Tag.1.Key")!] = params.get("Tag.1.Value")!;
    if (action === "DeleteTags") for (const id of ids) delete byId(id).tags[params.get("Tag.1.Key")!];
    if (action === "DescribeInstanceAttribute") {
      return new Response("<R><instanceInitiatedShutdownBehavior><value>stop</value></instanceInitiatedShutdownBehavior></R>");
    }
    if (action === "DescribeVolumes") {
      // One 100 GiB disk on each instance asked about.
      const owners = [...params].filter(([key]) => key.startsWith("Filter.1.Value.")).map(([, id]) => id);
      const volumes = owners.map((id) => `<item><size>100</size><volumeType>gp3</volumeType><attachmentSet><item><instanceId>${id}</instanceId></item></attachmentSet></item>`);
      return new Response(`<R><volumeSet>${volumes.join("")}</volumeSet></R>`);
    }
    if (action === "DescribeInstanceTypes") {
      return new Response("<R><instanceTypeSet><item><instanceType>t3.large</instanceType><vCpuInfo><defaultVCpus>2</defaultVCpus></vCpuInfo><memoryInfo><sizeInMiB>8192</sizeInMiB></memoryInfo></item></instanceTypeSet></R>");
    }
    if (action === "DescribeSpotInstanceRequests") {
      const requests = instances
        .filter((entry) => entry.spotRequest && (!filters.has("instance-id") || filters.get("instance-id")!.includes(entry.id)))
        .map(
          (entry) =>
            `<item><spotInstanceRequestId>sir-${entry.id}</spotInstanceRequestId><type>${entry.spotRequest}</type><status><code>${entry.spotStatus ?? "fulfilled"}</code></status><instanceId>${entry.id}</instanceId></item>`,
        );
      return new Response(`<R><spotInstanceRequestSet>${requests.join("")}</spotInstanceRequestSet></R>`);
    }
    // Zone IDs are the account's own: here us-east-1a is use1-az4, and AWS has less spot capacity there than in us-east-1b.
    if (action === "DescribeAvailabilityZones") {
      return new Response("<R><availabilityZoneInfo><item><zoneName>us-east-1a</zoneName><zoneId>use1-az4</zoneId></item><item><zoneName>us-east-1b</zoneName><zoneId>use1-az6</zoneId></item></availabilityZoneInfo></R>");
    }
    if (action === "GetSpotPlacementScores") {
      return new Response("<R><spotPlacementScoreSet><item><availabilityZoneId>use1-az6</availabilityZoneId><score>3</score></item><item><availabilityZoneId>use1-az4</availabilityZoneId><score>1</score></item></spotPlacementScoreSet></R>");
    }
    if (action === "DescribeSpotPriceHistory") {
      return new Response("<R><spotPriceHistorySet><item><spotPrice>0.031200</spotPrice></item></spotPriceHistorySet></R>");
    }
    return new Response(`<${action}Response><return>true</return></${action}Response>`);
  };
  return { control, actions, groups, fetch, done: (name: string) => actions.filter((entry) => entry.action === name).map((entry) => [...entry.params].filter(([key]) => /^(InstanceId|ResourceId)\./.test(key)).map(([, id]) => id)).flat() };
}

type Target = (id: string) => Promise<SshTarget>;

/** Signs in as SSH would, reading where first, then answers every command with `exitCode`. */
function recordingTransport(exitCode = 0) {
  const commands: string[] = [];
  const transport = (target: Target): Transport => ({
    run: async (id, command) => {
      await target(id);
      commands.push(command);
      return { exitCode, stdout: new Uint8Array(), stderr: exitCode ? "ssh: connect to host 203.0.113.9 port 22: Operation timed out" : "" };
    },
    forward: async (_id, port) => port + 10_000,
    close: () => {},
  });
  return { commands, transport };
}

const publicKey = async () => "ssh-ed25519 AAAAvmbridge vmbridge";
const timing = { pollMs: 1, startMs: 1_000, sshMs: 1_000, stopMs: 1_000 };

/** This computer's public address, as checkip would tell it. */
let here = "198.51.100.7";
const ownAddress = async () => here;

function setup(instances: FakeInstance[], picked = instances.map((entry) => entry.id)) {
  const api = fakeAws(instances);
  const { commands, transport } = recordingTransport();
  const provider = aws({ accessKeyId: "AKIAFAKE", secretAccessKey: "secret", region: "us-east-1", instances: picked, user: "ubuntu", fetch: api.fetch, transport, publicKey, ownAddress, timing });
  return { api, commands, provider };
}

const labels = { vmbridge: "b1", "sandbox-sdk": "1" };

describe("claiming instances", () => {
  test("a new VM claims the first free picked instance, starts it and sets it up", async () => {
    const instances: FakeInstance[] = [
      { id: "i-other", state: "stopped", tags: { vmbridge: JSON.stringify({ vmbridge: "b2", "sandbox-sdk-key": "vm-9" }) } },
      { id: "i-windows", state: "stopped", platform: "Windows", tags: {} },
      { id: "i-gone", state: "terminated", tags: {} },
      { id: "i-free", state: "stopped", tags: { Name: "dev box" } },
      { id: "i-unpicked", state: "stopped", tags: {} },
    ];
    const { api, commands, provider } = setup(instances, ["i-other", "i-windows", "i-gone", "i-free"]);
    const info = await provider.create({ key: "vm-1", labels });
    expect(info).toMatchObject({ id: "i-free", key: "vm-1", labels, state: "running" });
    expect(instances[3]!.tags.vmbridge).toBe(JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }));
    expect(api.done("StartInstances")).toEqual(["i-free"]);
    // A new claim clears what a VM that held the instance before left, and keeps VM Bridge's key.
    const boot = commands.find((command) => command.includes("authorized_keys"));
    expect(boot).toContain("rm -rf '/workspace/.vmbridge/t3' '/workspace/.vmbridge/t3-home'");
    expect(boot).toContain("AAAAvmbridge");
    expect(boot).toContain("vmbridge-idle.sh");
  });

  test("a retried create finds the instance it claimed, and setup clears nothing", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "stopped", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const { api, commands, provider } = setup(instances);
    expect((await provider.create({ key: "vm-1", labels })).id).toBe("i-a");
    expect(api.done("CreateTags")).toEqual([]);
    expect(commands.join("\n")).not.toContain("rm -rf");
  });

  test("two VMs created at once claim different instances, and a third finds none", async () => {
    const instances: FakeInstance[] = [
      { id: "i-a", state: "stopped", tags: {} },
      { id: "i-b", state: "running", tags: {} },
    ];
    const { provider } = setup(instances);
    const [a, b] = await Promise.all([provider.create({ key: "vm-1", labels }), provider.create({ key: "vm-2", labels })]);
    expect([a.id, b.id]).toEqual(["i-a", "i-b"]);
    const error = await provider.create({ key: "vm-3", labels }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).code).toBe("quota");
  });

  test("an instance already running when VM Bridge connects gets the boot script once", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const { commands, provider } = setup(instances);
    await provider.connect("i-a");
    await provider.connect("i-a");
    expect(commands.filter((command) => command.includes("authorized_keys"))).toHaveLength(1);
  });

  test("an instance terminated outside VM Bridge reads as gone, so its VM is too", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "terminated", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const { provider } = setup(instances);
    const error = await provider.connect("i-a").catch((caught: unknown) => caught);
    expect((error as SandboxError).code).toBe("not_found");
  });

  test("lists and finds the instances it holds by label", async () => {
    const instances: FakeInstance[] = [
      { id: "i-a", state: "stopped", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } },
      { id: "i-b", state: "running", tags: { vmbridge: JSON.stringify({ vmbridge: "b2", "sandbox-sdk": "1", "sandbox-sdk-key": "vm-2" }) } },
      { id: "i-c", state: "running", tags: {} },
    ];
    const { provider } = setup(instances);
    const listed = await provider.list({ vmbridge: "b1" });
    // Stopped reads as paused, so the SDK wakes it rather than taking it for gone.
    expect(listed).toEqual([{ id: "i-a", key: "vm-1", labels, state: "paused", createdAt: Date.parse("2026-12-01T10:00:00.000Z") }]);
    expect((await provider.find("vm-2"))?.id).toBe("i-b");
  });
});

describe("spot capacity", () => {
  test("no capacity, or a spot instance AWS took back, is a wait rather than a failure, even after the SDK rebuilds the error", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "stopped", spot: true, spotRequest: "persistent", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const { api, provider } = setup(instances);
    const driver = sdkDriver({ id: "aws", provider, sleep: "pause" });
    const wake = () => driver.wake({ key: "vm-1", size: sizeOf("aws", "instance"), labels, ports: [], sandboxId: "i-a", checkpoint: null }).catch((error: unknown) => error);
    for (const [code, takenBack] of [["InsufficientInstanceCapacity", false], ["IncorrectSpotRequestState", true]] as const) {
      api.control.startError = code;
      const error = await wake();
      expect(isNoCapacity(error)).toBe(true);
      expect(isTakenBack(error)).toBe(takenBack);
    }
    api.control.startError = "UnauthorizedOperation";
    expect(isNoCapacity(await wake())).toBe(false);
    api.control.startError = null;
    expect(await wake()).toMatchObject({ id: "i-a" });
  });

  test("tells which instances AWS is about to take back, from their spot requests' status", async () => {
    const instances: FakeInstance[] = [
      { id: "i-a", state: "running", spot: true, spotRequest: "persistent", spotStatus: "marked-for-stop", tags: {} },
      { id: "i-b", state: "running", spot: true, spotRequest: "persistent", tags: {} },
      { id: "i-c", state: "running", spot: true, spotRequest: "one-time", spotStatus: "instance-terminated-no-capacity", tags: {} },
      { id: "i-d", state: "running", spot: true, spotRequest: "persistent", spotStatus: "marked-for-stop", tags: {} },
    ];
    const { provider } = setup(instances);
    // Only the instances asked about: i-d is another VM Bridge's, or none's.
    expect(await provider.reclaiming(["i-a", "i-b", "i-c"])).toEqual(new Set(["i-a", "i-c"]));
    expect(await provider.reclaiming([])).toEqual(new Set());
  });

  test("an instance AWS stopped and started again on its own is set up again at its new address", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", spot: true, publicIp: "203.0.113.1", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const api = fakeAws(instances);
    const hosts: string[] = [];
    const boots = () => hosts.filter((entry) => entry.endsWith("boot")).length;
    const transport = (target: Target): Transport => ({
      run: async (id, command) => {
        const { host } = await target(id);
        hosts.push(command.includes("authorized_keys") ? `${host} boot` : host);
        return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
      },
      forward: async (_id, port) => port + 10_000,
      close: () => {},
    });
    const provider = aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", instances: ["i-a"], user: "ubuntu", fetch: api.fetch, transport, publicKey, ownAddress, timing });
    const driver = sdkDriver({ id: "aws", provider, sleep: "pause" });
    const wake = () => driver.wake({ key: "vm-1", size: sizeOf("aws", "instance"), labels, ports: [], sandboxId: "i-a", checkpoint: null });

    const box = await wake();
    await box.run("echo hi");
    expect(boots()).toBe(1);
    expect(hosts.at(-1)).toBe("203.0.113.1");

    // AWS takes the instance back and starts it again, with a new public address, while VM Bridge waits.
    instances[0] = { ...instances[0]!, publicIp: "203.0.113.2", launchTime: "2026-12-10T17:35:23.000Z" };
    await (await wake()).run("echo hi");
    expect(boots()).toBe(2);
    expect(hosts.at(-1)).toBe("203.0.113.2");

    // Connecting again to the same start boots nothing.
    await (await wake()).run("echo hi");
    expect(boots()).toBe(2);
  });
});

describe("releasing instances", () => {
  test("deleting a VM stops its instance and removes VM Bridge's tag, and never terminates it", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", tags: { Name: "dev", vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const { api, provider } = setup(instances);
    await provider.destroy("i-a");
    expect(api.done("StopInstances")).toEqual(["i-a"]);
    expect(instances[0]!.tags).toEqual({ Name: "dev" });
    expect(api.actions.map((entry) => entry.action)).not.toContain("TerminateInstances");
  });

  test("an instance that was running before a failed claim is released and left running", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", tags: {} }];
    const api = fakeAws(instances);
    const { transport } = recordingTransport(1);
    const provider = aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", instances: ["i-a"], user: "ubuntu", fetch: api.fetch, transport, publicKey, timing: { ...timing, sshMs: 5 } });
    await expect(provider.create({ key: "vm-1", labels })).rejects.toThrow("could not sign in");
    expect(api.done("StopInstances")).toEqual([]);
    expect(instances[0]!.tags).toEqual({});
  });
});

describe("SSH access", () => {
  const onlyHere = (address: string) => [{ protocol: "tcp", from: "22", to: "22", cidr: `${address}/32` }];

  test("opens port 22 to this computer only, with a security group of its own, and takes it off on release", async () => {
    here = "198.51.100.7";
    const instances: FakeInstance[] = [{ id: "i-a", state: "stopped", publicIp: "203.0.113.9", tags: {} }];
    const { api, provider } = setup(instances);
    await provider.create({ key: "vm-1", labels });
    expect(api.groups.get("sg-vmbridge")).toEqual({ name: "vmbridge-ssh", vpc: "vpc-1", rules: onlyHere("198.51.100.7") });
    // Added to the instance's own groups, which are left as they were.
    expect(instances[0]!.groups).toEqual(["sg-own", "sg-vmbridge"]);
    // Every SSH attempt does not ask AWS again.
    expect(api.actions.filter((entry) => entry.action === "AuthorizeSecurityGroupIngress")).toHaveLength(1);
    await provider.destroy("i-a");
    expect(instances[0]!.groups).toEqual(["sg-own"]);
  });

  test("a new address of this computer replaces the old one, and anything else in the group goes", async () => {
    here = "198.51.100.8";
    const instances: FakeInstance[] = [{ id: "i-a", state: "stopped", publicIp: "203.0.113.9", groups: ["sg-own", "sg-vmbridge"], tags: {} }];
    const api = fakeAws(
      instances,
      new Map([
        ["sg-vmbridge", { name: "vmbridge-ssh", vpc: "vpc-1", rules: [...onlyHere("198.51.100.7"), { protocol: "tcp", from: "0", to: "65535", cidr: "0.0.0.0/0" }, { protocol: "tcp", from: "22", to: "22", cidr: "::/0" }] }],
      ]),
    );
    const { transport } = recordingTransport();
    const provider = aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", instances: ["i-a"], user: "ubuntu", fetch: api.fetch, transport, publicKey, ownAddress, timing });
    await provider.create({ key: "vm-1", labels });
    expect(api.groups.get("sg-vmbridge")!.rules).toEqual(onlyHere("198.51.100.8"));
    expect(api.actions.map((entry) => entry.action)).not.toContain("CreateSecurityGroup");
    expect(api.actions.map((entry) => entry.action)).not.toContain("ModifyNetworkInterfaceAttribute");
  });

  test("a reconnect after this computer moved to another network lets its new address in instead", async () => {
    here = "198.51.100.7";
    const instances: FakeInstance[] = [{ id: "i-a", state: "stopped", publicIp: "203.0.113.9", tags: {} }];
    const { api, provider } = setup(instances);
    await provider.create({ key: "vm-1", labels });
    here = "192.0.2.44";
    await provider.connect("i-a");
    expect(api.groups.get("sg-vmbridge")!.rules).toEqual(onlyHere("192.0.2.44"));
  });

  test("when port 22 cannot be opened, VM Bridge still tries SSH and says why it failed", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", publicIp: "203.0.113.9", tags: {} }];
    const api = fakeAws(instances, new Map(), ["CreateSecurityGroup"]);
    const { transport } = recordingTransport(255);
    const provider = aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", instances: ["i-a"], user: "ubuntu", fetch: api.fetch, transport, publicKey, ownAddress, timing: { ...timing, sshMs: 5 } });
    await expect(provider.create({ key: "vm-1", labels })).rejects.toThrow("Opening port 22 to this computer failed: AWS: UnauthorizedOperation");
  });
});

describe("prices", () => {
  test("an on-demand VM costs its type, its disks and its public address", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", publicIp: "203.0.113.5", tags: { Name: "dev box" } }];
    const { provider } = setup(instances);
    const disk = (100 * 0.08) / 730;
    expect(await provider.machine("i-a")).toEqual({ name: "dev box", machine: "t3.large, on-demand", runningHourly: 0.0832 + disk + 0.005, asleepHourly: disk, spotCapacity: null });
  });

  test("a spot VM costs the spot price", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "stopped", spot: true, tags: {} }];
    const machine = await setup(instances).provider.machine("i-a");
    expect(machine.name).toBeNull();
    expect(machine.machine).toBe("t3.large, spot");
    expect(machine.runningHourly).toBeCloseTo(0.0312 + (100 * 0.08) / 730, 9);
    // Its zone, by the account's own zone IDs, beside the region's best.
    expect(machine.spotCapacity).toEqual({ zone: "us-east-1a", score: 1, best: { zone: "us-east-1b", score: 3 } });
  });

  test("reads the on-demand price from a Price List product", () => {
    const product = { terms: { OnDemand: { x: { priceDimensions: { y: { pricePerUnit: { USD: "0.0000000000" } }, z: { pricePerUnit: { USD: "0.1664" } } } } } } };
    expect(onDemandPrice([JSON.stringify(product)])).toBe(0.1664);
    expect(onDemandPrice([])).toBeNull();
  });
});

describe("instance picker", () => {
  test("shows each instance's machine, addresses and price, and no price for spot instances", async () => {
    const instances: FakeInstance[] = [
      { id: "i-b", state: "running", publicIp: "203.0.113.5", tags: { Name: "web", vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } },
      { id: "i-a", state: "stopped", spot: true, spotRequest: "persistent", tags: { Name: "api" } },
      { id: "i-w", state: "stopped", platform: "Windows", tags: {} },
    ];
    const choices = await setup(instances).provider.choices();
    expect(choices.map((choice) => choice.value)).toEqual(["i-a", "i-b"]);
    expect(choices[1]!.instance).toEqual({
      name: "web",
      type: "t3.large",
      vcpus: 2,
      memoryGib: 8,
      arch: "arm64",
      state: "running",
      zone: "us-east-1a",
      publicIp: "203.0.113.5",
      privateIp: "10.0.0.5",
      ipv6: null,
      diskGib: 100,
      hourly: 0.0832,
      spot: false,
      inUse: true,
      runningSince: Date.parse("2026-12-01T10:00:00.000Z"),
      warning: null,
      capacity: null,
    });
    // Stopped, so no public IP yet, which is no reason to warn. Its spot capacity, beside the region's best zone.
    expect(choices[0]!.instance).toMatchObject({ spot: true, hourly: null, runningSince: null, inUse: false, publicIp: null, warning: null });
    expect(choices[0]!.instance?.capacity).toEqual({ zone: "us-east-1a", score: 1, best: { zone: "us-east-1b", score: 3 } });
  });

  test("warns about a running instance with no public address", async () => {
    const [choice] = await setup([{ id: "i-a", state: "running", tags: {} }]).provider.choices();
    expect(choice!.instance?.warning).toBe("No public IP, so VM Bridge can reach it only from inside its network.");
  });

  test("warns that a one-time spot instance could never sleep", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", publicIp: "203.0.113.5", spot: true, spotRequest: "one-time", tags: {} }];
    const [choice] = await setup(instances).provider.choices();
    expect(choice!.instance?.warning).toBe("AWS can't stop a one-time spot instance, so its VM could never sleep.");
  });
});

describe("AWS API", () => {
  test("parses EC2 XML, with entities", () => {
    const root = parseXml('<?xml version="1.0"?><A><b>x &amp; y</b><c/><d><e>1</e></d></A>');
    expect(root.name).toBe("A");
    expect(root.children.map((entry) => [entry.name, entry.text])).toEqual([["b", "x & y"], ["c", ""], ["d", ""]]);
  });

  test("a missing permission is an auth error without AWS's encoded blob", async () => {
    const fetch = async () =>
      new Response(
        "<Response><Errors><Error><Code>UnauthorizedOperation</Code><Message>You are not authorized to perform this operation. Encoded authorization failure message: abc123</Message></Error></Errors></Response>",
        { status: 403 },
      );
    const error = await awsApi({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", fetch }).ec2("StartInstances").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).code).toBe("auth");
    expect((error as Error).message).toBe("AWS: You are not authorized to perform this operation.");
  });
});

test("the boot script runs in bash", async () => {
  const script = bootScript("ssh-ed25519 AAAA test", true, false);
  const child = Bun.spawn(["bash", "-n", "-c", script], { stderr: "pipe" });
  expect(await child.exited).toBe(0);
});

// As root, or where /workspace exists, the script would not need sudo, or would change the real folder.
test.skipIf(process.getuid?.() === 0 || existsSync("/workspace"))("without passwordless sudo, the boot script says what to run once instead of going on", async () => {
  const home = mkdtempSync(join(tmpdir(), "vmbridge-boot-"));
  try {
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin", "sudo"), "#!/bin/sh\necho 'sudo: a password is required' >&2\nexit 1\n", { mode: 0o755 });
    const script = join(home, "boot.sh");
    writeFileSync(script, bootScript("ssh-ed25519 AAAA test", false, false));
    const child = Bun.spawn(["bash", script], { env: { ...process.env, HOME: home, PATH: `${join(home, "bin")}:${process.env.PATH}` }, stderr: "pipe" });
    expect(await child.exited).toBe(1);
    expect(await new Response(child.stderr).text()).toContain("has no passwordless sudo. Run this there once: sudo mkdir -p /workspace && sudo chown");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("AWS can be added only when VM Bridge starts with it enabled", () => {
  const saved = process.env.VMBRIDGE_ENABLE_AWS_PROVIDER;
  try {
    delete process.env.VMBRIDGE_ENABLE_AWS_PROVIDER;
    expect(providerEnabled("aws")).toBe(false);
    expect(providerEnabled("vast")).toBe(true);
    process.env.VMBRIDGE_ENABLE_AWS_PROVIDER = "true";
    expect(providerEnabled("aws")).toBe(false);
    process.env.VMBRIDGE_ENABLE_AWS_PROVIDER = "1";
    expect(providerEnabled("aws")).toBe(true);
  } finally {
    if (saved === undefined) delete process.env.VMBRIDGE_ENABLE_AWS_PROVIDER;
    else process.env.VMBRIDGE_ENABLE_AWS_PROVIDER = saved;
  }
});
