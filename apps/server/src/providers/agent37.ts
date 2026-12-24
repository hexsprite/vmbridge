import { SandboxError } from "@opencoredev/sandbox-sdk";
import { agent37 } from "@opencoredev/sandbox-sdk/agent37";
import { sdkDriver } from "./sdk.ts";
import { regionField, required, shape, type MachineInfo, type ProviderDefinition } from "./types.ts";

/**
 * Agent37 (agent37.com) through the SDK's adapter, from the `agent37-base` template. Instances are `default` type
 * (gVisor) in the US, and `vm` type in the other regions, which have no other. Sleep checkpoints memory, and any request
 * to one of the instance's URLs wakes it.
 */

/** Per hour for a `default` instance. Agent37 publishes monthly rates and meters them per minute over 730 hours. */
export const agent37Rates = { vcpuHour: 0.8 / 730, gibHour: 0.7 / 730, diskGibHour: 0.08 / 730 };
/** What a `vm` instance costs for CPU and memory, as a multiple of a `default` one. Its disk costs the same. */
const vmCompute = 2.5;

/** The regions besides the US. */
const regions = [
  { value: "eu", label: "Europe" },
  { value: "ap-south", label: "Mumbai" },
] as const;

/** The parts of Agent37's instance object that set its price. */
interface Instance {
  type: string;
  region: string;
  resources: { cpu: number; memory: number; disk: number };
}

/** A `vm` instance's own price, which holds wherever new VMs go now. Others have the published one. */
function machineInfo({ type, region, resources: { cpu, memory, disk } }: Instance): MachineInfo {
  if (type !== "vm") return { name: null, machine: null, runningHourly: null, asleepHourly: null, spotCapacity: null };
  const place = regions.find((entry) => entry.value === region)?.label ?? region;
  const asleepHourly = disk * agent37Rates.diskGibHour;
  const compute = cpu * agent37Rates.vcpuHour + memory * agent37Rates.gibHour;
  return { name: null, machine: `${shape(cpu, memory).label}, ${place}`, runningHourly: compute * vmCompute + asleepHourly, asleepHourly, spotCapacity: null };
}

/**
 * The port's preview URL with the workspace key in a header, which Agent37's edge removes before it forwards the
 * request, so the VM never sees it. The SDK's own preview is a signed URL that expires within a week, and VM Bridge
 * keeps a T3 connection for as long as the VM is awake. The header is a getter, so connections kept across a new key,
 * such as T3's and OpenCode's, send the key `apiKey` returns at each request. It is also read outside requests, so
 * `apiKey` must not throw: with no key saved it returns an empty one, which Agent37 refuses.
 */
export function agent37Preview(apiKey: () => string, id: string, port: number) {
  // The key goes wherever the URL points, so the ID must stay a single label under agent37.app.
  if (!/^[a-z0-9]{1,63}$/i.test(id)) throw new SandboxError("Agent37 returned an instance ID VM Bridge does not expect.", { code: "provider", provider: "agent37" });
  return {
    url: `https://${id}-${port}.agent37.app`,
    headers: {
      get "X-Agent37-Key"() {
        return apiKey();
      },
    },
  };
}

export const agent37Provider: ProviderDefinition = {
  id: "agent37",
  label: "Agent37",
  website: "https://www.agent37.com/?ref=vmbridge",
  fields: [
    { key: "apiKey", label: "API key", kind: "secret", required: true, placeholder: "sk_live_..." },
    regionField([{ value: "", label: "US" }, ...regions], ` CPU and memory cost ${vmCompute} times as much outside the US.`),
  ],
  features: {
    sleep: "pause",
    keepsDisk: true,
    // Agent37 says a wake rarely boots fresh instead. VM Bridge then starts T3 and OpenCode again, as after any reboot.
    keepsMemory: true,
  },
  // Every shape of the default instance type, with its default disk, which Agent37 bills running or asleep. Awake VMs
  // share 32 GB of memory until the account's first top-up, then 40 GB.
  sizes: [shape(2, 4, { diskGb: 4 }), shape(4, 8, { diskGb: 6 }), shape(4, 16, { diskGb: 12 }), shape(4, 32, { diskGb: 24 })],
  defaultSize: "4x8",
  open(config) {
    required(config, "apiKey", "Agent37 API key");
    // A VM keeps the driver it was opened with, so VMs already awake read the key saved now (as Boat does, see
    // `boatCredentials`): they use a new key, and stop once it is removed.
    const saved = () => (config.latest?.() ?? config.values).apiKey ?? "";
    const region = regions.find((entry) => entry.value === config.values.region)?.value;
    const provider = agent37({
      region,
      type: region && "vm",
      // The SDK reads this at each request.
      get apiKey() {
        const key = saved();
        if (!key) throw new SandboxError("Add an Agent37 API key in Accounts.", { code: "auth", provider: "agent37" });
        return key;
      },
    });
    const driver = sdkDriver({
      id: "agent37",
      provider: { ...provider, previewUrl: async (id, port) => agent37Preview(saved, id, port) },
      sleep: "pause",
      // Agent37 sleeps a VM after this long with no traffic through its URLs, in case VM Bridge is down. VM Bridge's
      // ping on the T3 socket counts as traffic, so it never fires while VM Bridge holds the VM.
      create: { idleTimeoutMs: 60 * 60_000 },
    });
    return { ...driver, machine: async (id) => machineInfo(await provider.api.request<Instance>("GET", `/instances/${encodeURIComponent(id)}`)) };
  },
};
