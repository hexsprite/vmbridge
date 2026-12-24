import { Boxd, NotFoundError, type Proxy } from "@boxd-sh/sdk";
import { Boxd as BoxdWeb } from "@boxd-sh/sdk/web";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { boxd } from "@opencoredev/sandbox-sdk/boxd";
import { freestyle } from "@opencoredev/sandbox-sdk/freestyle";
import { instabox } from "@opencoredev/sandbox-sdk/instabox";
import { railway } from "@opencoredev/sandbox-sdk/railway";
import { superserve } from "@opencoredev/sandbox-sdk/superserve";
import { providerIds, type PastProviderId, type ProviderId, type VmShape, type VmSize } from "@vmbridge/contracts";
import { Sandbox } from "railway";
import { agent37Provider } from "./agent37.ts";
import { awsProvider } from "./aws.ts";
import { beadProvider } from "./bead.ts";
import { boatProvider } from "./boat.ts";
import { boxdWeb, boxdWebError, useBoxdWeb, type BoxdWebClient } from "./boxd-web.ts";
import { computeSdkProvider } from "./computesdk.ts";
import { cubicleProvider } from "./cubicle.ts";
import { daytonaProvider } from "./daytona.ts";
import { dockerProvider } from "./docker.ts";
import { e2bProvider } from "./e2b.ts";
import { microsandboxProvider } from "./microsandbox.ts";
import { sshProvider } from "./ssh-machine.ts";
import { vastProvider } from "./vast.ts";
import { sleep } from "../runtime.ts";
import { notFound, retryNotFound, sdkDriver } from "./sdk.ts";
import { bySize, everywhere, regionField, required, shape, type Box, type Driver, type ProviderDefinition } from "./types.ts";

export type { Box, Driver, ProviderDefinition, ProviderState } from "./types.ts";

const minutes = (count: number) => count * 60_000;

async function ignoreNotFound(request: Promise<unknown>) {
  try {
    await request;
  } catch (error) {
    if (!notFound(error)) throw error;
  }
}

// boxd suspends on its own after this long without traffic, in case VM Bridge is down.
const boxdIdleTimeoutMs = minutes(60);

interface BoxdProxies {
  list(machine: string): Promise<Pick<Proxy, "name" | "domain">[]>;
  create(machine: string, name: string, port: number): Promise<unknown>;
}

/**
 * A route to `port` beside the machine's default one, which T3 holds: boxd's own preview would point the default route
 * at `port`. It is made once and stays with the machine, as sleeping keeps it.
 */
async function boxdRoute(proxies: BoxdProxies, machine: string, port: number) {
  const name = `port-${port}`;
  const find = async () => (await proxies.list(machine)).find((proxy) => proxy.name === name);
  let route = await find();
  let made = false;
  if (!route) {
    await proxies.create(machine, name, port);
    route = await find();
    made = true;
  }
  if (!route) throw new Error(`boxd made no route to port ${port}.`);
  const url = `https://${route.domain}`;
  if (made) await reachable(url);
  return { url };
}

/**
 * A new boxd route takes up to about 20 seconds before requests reach it at all. Any answer, even an error for a port
 * nothing listens on yet, means it is in place. Gives up after a minute and leaves the caller to fail as before.
 */
async function reachable(url: string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const answered = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) }).then(
      async (response) => {
        await response.body?.cancel();
        return true;
      },
      () => false,
    );
    if (answered) return;
    await sleep(500);
  }
}

/** Writing a machine's memory to disk takes longer the more it holds, so these calls get more than the usual 30 seconds. */
const boxdSleepTimeoutMs = minutes(2);

/**
 * How both boxd drivers sleep and wake a machine. boxd's `pause` keeps memory in RAM and bills it, so VM Bridge
 * hibernates instead, which writes memory to disk and bills only the disk. `wake` takes a hibernated machine and one an
 * older VM Bridge paused, where `resume` refuses a hibernated one.
 *
 * A machine is awake before anything connects to it, and is deleted without connecting: connecting reads a file in it,
 * and boxd only promises that web requests, SSH and commands wake a hibernated machine.
 */
export function boxdSleep(
  driver: Driver,
  provider: { destroy(id: string): Promise<void> },
  apiKey: string,
  call: <T>(request: (machines: Pick<BoxdWebClient["machines"], "get" | "hibernate" | "wake">) => Promise<T>) => Promise<T>,
): Driver {
  const ask = <T>(id: string, request: Parameters<typeof call<T>>[0]) =>
    call(request).catch((error: unknown) => {
      throw boxdWebError(error, apiKey, id);
    });
  return {
    ...driver,
    async sleep({ id }) {
      await ask(id, (machines) => machines.hibernate(id));
      return {};
    },
    async wake({ sandboxId: id }) {
      const deadline = Date.now() + minutes(2);
      while ((await ask(id, (machines) => machines.get(id))).status !== "running") {
        try {
          await ask(id, (machines) => machines.wake(id));
          break;
        } catch (error) {
          // Refused while the machine is still going to sleep, or because a request woke it meanwhile.
          const refused = error instanceof SandboxError && error.code === "invalid_argument";
          if (!refused || Date.now() > deadline) throw error;
        }
        await sleep(1_000);
      }
      return driver.connect(id);
    },
    destroy: (id) => provider.destroy(id),
  };
}

/** boxd over grpc-js, through the SDK's boxd adapter. The default on Bun. */
function boxdGrpcDriver(apiKey: string) {
  const provider = boxd({ apiKey });
  const driver = sdkDriver({
    id: "boxd",
    provider,
    sleep: "pause",
    create: { idleTimeoutMs: boxdIdleTimeoutMs },
    // boxd takes an empty list as no limit.
    async reachableHosts(id) {
      const client = new Boxd({ apiKey });
      try {
        const { egressAllow } = await client.machines.get(id);
        return egressAllow.length ? egressAllow : null;
      } finally {
        await client.close();
      }
    },
    // Listing would otherwise skip sleeping machines, and reading their labels wakes them.
    listSleeping: async () => (await provider.listSleeping()).map(({ id, state }) => ({ id, state })),
    // The SDK has no snapshot delete for boxd, so this uses boxd's own client.
    async deleteCheckpoint(name) {
      const client = new Boxd({ apiKey });
      try {
        await client.snapshots.delete(name);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      } finally {
        await client.close();
      }
    },
  });
  return {
    ...boxdSleep(driver, provider, apiKey, async (request) => {
      const client = new Boxd({ apiKey, timeout: boxdSleepTimeoutMs });
      try {
        return await request(client.machines);
      } finally {
        await client.close();
      }
    }),
    async preview(box: Box, port: number) {
      const client = new Boxd({ apiKey });
      try {
        return await boxdRoute(client.machines.proxies, box.id, port);
      } finally {
        await client.close();
      }
    },
  };
}

/** boxd over gRPC-web, for Workers. Its provider deletes snapshots itself. */
function boxdWebDriver(apiKey: string) {
  const client = new BoxdWeb({ apiKey, timeout: 30_000, maxRetries: 0 });
  const sleeper = new BoxdWeb({ apiKey, timeout: boxdSleepTimeoutMs, maxRetries: 0 });
  const provider = boxdWeb(client, { apiKey });
  const driver = sdkDriver({
    id: "boxd",
    provider,
    sleep: "pause",
    create: { idleTimeoutMs: boxdIdleTimeoutMs },
    listSleeping: provider.listSleeping,
  });
  return {
    ...boxdSleep(driver, provider, apiKey, (request) => request(sleeper.machines)),
    preview: (box: Box, port: number) => boxdRoute(client.machines.proxies, box.id, port),
  };
}

const boxdProvider: ProviderDefinition = {
  id: "boxd",
  label: "boxd",
  website: "https://boxd.sh",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true }],
  features: {
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: true,
    // The driver for Workers sets none.
    limitsInternet: !useBoxdWeb(),
  },
  // Each with 100 GB of disk.
  sizes: [shape(1, 4), shape(2, 8), shape(4, 16), shape(8, 32)],
  defaultSize: "2x8",
  open(config) {
    const apiKey = required(config, "apiKey", "boxd API key");
    const driver = useBoxdWeb() ? boxdWebDriver(apiKey) : boxdGrpcDriver(apiKey);
    return { ...driver, create: (input, from) => retryNotFound(() => driver.create(input, from), { signal: input.signal }) };
  },
};

/**
 * How long Instabox may take to save a snapshot. It copies the whole disk: about 4 minutes in a live run with 1 GB of a
 * repository's tools, close to the SDK's 5 minute limit, past which the snapshot is still saved but nobody deletes it.
 */
const instaboxSnapshotMs = minutes(20);

const instaboxProvider: ProviderDefinition = {
  id: "instabox",
  label: "Instabox",
  website: "https://instabox.sh",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true }],
  features: {
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: true,
  },
  // Each plan allows some of these, and Instabox refuses the rest: Free only 4 vCPU, 8 GB, Pro up to 8 vCPU, 16 GB,
  // Builder up to 16 vCPU, 32 GB.
  sizes: [shape(2, 4), shape(4, 8), shape(8, 16), shape(16, 32), shape(32, 64)],
  defaultSize: "4x8",
  open(config) {
    const apiKey = required(config, "apiKey", "Instabox API key");
    const patient = sdkDriver({ id: "instabox", provider: instabox({ apiKey, operationTimeoutMs: instaboxSnapshotMs }), sleep: "pause" });
    const driver = sdkDriver({
      id: "instabox",
      provider: instabox({ apiKey }),
      sleep: "pause",
      // Instabox allows 5 to 30 minutes. Use the longest as a safety net behind VM Bridge's own sleep.
      create: { idleTimeoutMs: minutes(30) },
    });
    return {
      ...driver,
      create: (input, from) =>
        driver.create(input, from).catch((error: unknown) => {
          throw instaboxError(error);
        }),
      snapshot: async (box) => patient.snapshot!(await patient.connect(box.id)),
    };
  },
};

/**
 * Instabox answers 429 `quota_exceeded` when the plan has no machine to spare: the free plan allows one, and a
 * suspended machine counts. The SDK words every limit the same vague way, so this one says what to do. It stays a
 * `quota` error, which VM Bridge handles as a full plan.
 */
export function instaboxError(error: unknown) {
  const planFull = error instanceof SandboxError && error.code === "quota" && String(error.cause).includes('"providerCode":"quota_exceeded"');
  if (!planFull) return error;
  return new SandboxError("Your Instabox plan's machine limit is reached. Delete a machine or upgrade the plan.", {
    code: "quota",
    provider: "instabox",
    cause: error,
  });
}

const railwayProvider: ProviderDefinition = {
  id: "railway",
  label: "Railway",
  website: "https://railway.com",
  fields: [
    { key: "token", label: "API token", kind: "secret", required: true },
    {
      key: "environmentId",
      label: "Environment ID",
      kind: "text",
      required: true,
      help: "The Railway environment that holds the sandboxes.",
    },
    regionField([
      { value: "", label: "Your workspace's default" },
      { value: "us-west2", label: "US West (California)" },
      { value: "us-east4-eqdc4a", label: "US East (Virginia)" },
      { value: "europe-west4-drams3a", label: "Europe (Amsterdam)" },
      { value: "asia-southeast1-eqsg3a", label: "Southeast Asia (Singapore)" },
    ]),
  ],
  features: {
    sleep: "checkpoint",
    keepsDisk: true,
    keepsMemory: false,
  },
  // Railway takes any CPU and memory up to its plan's most for one sandbox: Hobby 8 vCPU, 8 GB, Pro 24 vCPU, 24 GB.
  sizes: [shape(1, 2), shape(2, 4), shape(4, 8), shape(8, 8), shape(8, 16), shape(24, 24)],
  defaultSize: "2x4",
  open(config) {
    // Railway has no pause, and its idle timeout destroys the VM, so VM Bridge never sets one.
    // Sleep is a checkpoint followed by destroy, and waking restores the checkpoint.
    const auth = {
      token: required(config, "token", "Railway API token"),
      environmentId: required(config, "environmentId", "Railway environment ID"),
    };
    return sdkDriver({
      id: "railway",
      provider: railway(auth),
      // Railway sets CPU, memory and region per client, not per create. A checkpoint starts in the region it was made
      // in, and Railway refuses it any other, so a VM asleep since before the region changed wakes where it was.
      sized: (size, from) =>
        railway({ ...auth, resources: { cpu: size.vcpus, memoryGB: size.memoryGb }, region: from ? undefined : config.values.region }),
      sleep: "checkpoint",
      // Railway keeps checkpoints until deleted, and deletes them by ID, not by the key the SDK returns.
      async deleteCheckpoint(key) {
        // Railway would call the global fetch as a method of its config, which Workers refuses.
        const options = { ...auth, fetch: fetch.bind(globalThis) };
        const checkpoint = (await Sandbox.checkpoints(options)).find((entry) => entry.key === key);
        if (checkpoint) await Sandbox.deleteCheckpoint(checkpoint.id, options);
      },
    });
  },
};

/**
 * Freestyle's own snapshots VMs of each size start from. Each plan allows VMs up to a size, and Freestyle refuses bigger
 * ones: Free 4 vCPU, 8 GB, Hobby 8 vCPU, 16 GB.
 */
const freestyleImages = [
  { size: shape(2, 4), snapshotId: "freestyle/ubuntu-sm" },
  { size: shape(4, 8), snapshotId: "freestyle/ubuntu" },
  { size: shape(8, 16), snapshotId: "freestyle/ubuntu-lg" },
  { size: shape(16, 32), snapshotId: "freestyle/ubuntu-xl" },
  { size: shape(32, 64), snapshotId: "freestyle/ubuntu-2xl" },
];

const freestyleProvider: ProviderDefinition = {
  id: "freestyle",
  label: "Freestyle",
  website: "https://freestyle.sh",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true }],
  features: {
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: true,
  },
  sizes: freestyleImages.map((image) => image.size),
  defaultSize: "4x8",
  open(config) {
    const options = {
      apiKey: required(config, "apiKey", "Freestyle API key"),
      // The SDK's 30 s default cut off a delete of a VM that had just run T3 and an agent. Freestyle finished it anyway.
      requestTimeoutMs: 2 * 60_000,
    };
    const provider = freestyle(options);
    return sdkDriver({
      id: "freestyle",
      provider,
      // A VM is the size of the snapshot it starts from, and a base snapshot keeps the size of the VM it was made from.
      sized: (size) => freestyle({ ...options, snapshotId: bySize(freestyleImages, size).snapshotId }),
      sleep: "pause",
      // Freestyle pauses a VM after this long without network traffic, in case VM Bridge is down.
      create: { idleTimeoutMs: minutes(60) },
      // The SDK has no snapshot delete for Freestyle.
      deleteCheckpoint: (snapshotId) => ignoreNotFound(provider.api.request("DELETE", `/v5/snapshots/${encodeURIComponent(snapshotId)}`)),
    });
  },
};

const superserveProvider: ProviderDefinition = {
  id: "superserve",
  label: "Superserve",
  website: "https://superserve.ai",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true, placeholder: "ss_live_..." }],
  features: {
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: true,
    limitsInternet: true,
  },
  // Superserve's own templates all have this machine. Others would need a template built for each size.
  sizes: [shape(2, 4)],
  defaultSize: "2x4",
  open(config) {
    const provider = superserve({
      apiKey: required(config, "apiKey", "Superserve API key"),
      // The SDK needs Python in the VM, which the default node-22 template lacks. VM Bridge installs Node itself.
      template: "superserve/python-3.11",
      // Superserve has no idle timer, only a cap on time awake. It pauses a VM awake this long, in case VM Bridge is down.
      autoPauseMs: minutes(12 * 60),
    });
    return sdkDriver({
      id: "superserve",
      provider,
      sleep: "pause",
      async reachableHosts(sandboxId) {
        const { network } = await provider.api.request<{ network?: { allow_out?: string[]; deny_out?: string[] } }>("GET", "/sandboxes/{sandboxId}", { params: { sandboxId } });
        return network?.deny_out?.includes(everywhere) ? (network.allow_out ?? []) : null;
      },
      // The SDK has no snapshot delete for Superserve.
      deleteCheckpoint: (snapshotId) => ignoreNotFound(provider.api.request("DELETE", `/snapshots/${encodeURIComponent(snapshotId)}`)),
    });
  },
};

export const providers: Record<ProviderId, ProviderDefinition> = {
  agent37: agent37Provider,
  aws: awsProvider,
  boat: boatProvider,
  boxd: boxdProvider,
  computesdk: computeSdkProvider,
  cubicle: cubicleProvider,
  daytona: daytonaProvider,
  docker: dockerProvider,
  e2b: e2bProvider,
  freestyle: freestyleProvider,
  instabox: instaboxProvider,
  microsandbox: microsandboxProvider,
  railway: railwayProvider,
  ssh: sshProvider,
  superserve: superserveProvider,
  vast: vastProvider,
  bead: beadProvider,
};

/** Whether VM Bridge supports a provider. Usage history can name one it no longer does. */
export const isProvider = (id: unknown): id is ProviderId => (providerIds as readonly unknown[]).includes(id);

/**
 * Whether a provider can be added: always, unless it is experimental. Those need VM Bridge started with
 * `--enable-<id>-provider` (such as `--enable-aws-provider`, see apps/cli/src/index.ts), which sets this variable, or
 * the variable set by hand.
 */
export const providerEnabled = (provider: ProviderId) => !providers[provider].experimental || process.env[`VMBRIDGE_ENABLE_${provider.toUpperCase()}_PROVIDER`] === "1";

/** Whether a provider offers this size. */
export const hasSize = (provider: ProviderId, size: VmSize) => providers[provider].sizes.some((entry) => entry.id === size);

/** Minutes a provider's VMs sit idle before they sleep when Settings has no number for it. */
export const defaultIdleMinutes = (provider: ProviderId) => providers[provider].idleMinutes ?? 5;

/**
 * One of a provider's sizes. IDs come from the database, where a migration should have moved any the provider no
 * longer lists, so an unknown one is the provider's default.
 */
export function sizeOf(provider: ProviderId, size: VmSize): VmShape {
  const { sizes, defaultSize } = providers[provider];
  const found = sizes.find((entry) => entry.id === size) ?? sizes.find((entry) => entry.id === defaultSize);
  if (!found) throw new Error(`${providers[provider].label} lists no ${defaultSize} size.`);
  return found;
}

/** A size's label in usage history, whose provider may be gone. */
export const pastSizeLabel = (provider: PastProviderId, size: VmSize) =>
  isProvider(provider) ? sizeOf(provider, size).label : size.replace(/^(\d+)x(\d+)$/, "$1 vCPU, $2 GB");

/** What a VM runs on: its size, or its own machine where it has one. ComputeSDK's only names the provider behind it. */
export function machineLabel({ provider, size, machine }: { provider: PastProviderId; size: VmSize; machine: string | null }) {
  if (machine && provider !== "computesdk") return machine;
  const label = pastSizeLabel(provider, size);
  return machine ? `${machine}, ${label}` : label;
}
